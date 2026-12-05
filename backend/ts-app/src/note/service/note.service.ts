/**
 * @file note.service.ts
 * @brief 笔记领域服务：发布、编辑、可见性门禁读取与状态流转。
 * @description getVisibleNote 对 PRIVATE/PENDING 返回 NOT_FOUND 而非 403（隐藏存在性防枚举），作者本人放行；看他人主页强制走 APPROVED+PUBLIC SQL 过滤。详情投影聚合标签与 UPLOADED 图片；状态变更经事务维护 updated_at。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Insertable, Kysely } from "kysely";
import type { Note as NoteTable } from "../../db/db.types";
import { DB, Db } from "../../db/kysely";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { PageResult } from "../../common/dto/page-result";
import { springPage, type SpringPage } from "../dto/spring-page";
import { toNoteListItem, type NoteListItem } from "../dto/note-list-item";
import type { NoteRow } from "../domain/note";
import type { NoteImageRow } from "../domain/note-image";
import { from as noteDetailFrom } from "../dto/note-detail-response";
import type { NoteDetailResponse } from "../dto/note-detail-response";
import { NoteImageRepository } from "../repository/note-image.repository";
import { NoteRepository } from "../repository/note.repository";
import { NoteTagRepository } from "../repository/note-tag.repository";
import {
  SENSITIVE_WORD_MATCHER,
  type SensitiveWordScanner,
} from "../../moderation/sensitive-word";
import { AiAuditService } from "../../moderation/ai-audit/ai-audit.service";
import { SearchOutboxService } from "../../outbox/search-outbox.service";

const DEFAULT_VISIBILITY = "PUBLIC";
const DEFAULT_STATUS = "PENDING";
const MAX_TITLE_LENGTH = 200;
const MAX_CONTENT_LENGTH = 10_000;
const MAX_TAG_COUNT = 20;
const MAX_TAG_LENGTH = 50;
const MAX_IMAGE_COUNT = 9;
const MAX_IMAGE_URL_LENGTH = 500;
const ALLOWED_VISIBILITIES = new Set(["PUBLIC", "PRIVATE", "FOLLOWERS"]);
const ALLOWED_STATUSES = new Set([
  "PENDING",
  "APPROVED",
  "REJECTED",
  "DELETED",
]);

/**
 * 笔记领域服务（对应 Java NoteService），协调笔记/图片/标签写入、审核任务以及
 * Kafka 领域事件，并为公开读取执行统一可见性门禁。创建和状态更新在数据库事务内执行，
 * 索引事件与业务写入落在同一事务的 outbox 表中，提交即保证最终投递。
 *
 * 作者身份必须来自上游认证主体；公开调用者对非 APPROVED+PUBLIC 内容统一得到 404，
 * 避免枚举草稿、私密内容或审核状态。
 */
@Injectable()
export class NoteService {
  constructor(
    private readonly noteRepository: NoteRepository,
    private readonly noteImageRepository: NoteImageRepository,
    private readonly noteTagRepository: NoteTagRepository,
    @Inject(DB) private readonly db: Db,
    // 事务性 outbox：索引事件在业务事务内落库，由后台 relay 投递，
    // 取代原先事务提交后 fire-and-forget 的尽力投递（进程崩溃会丢事件）。
    private readonly outbox: SearchOutboxService,
    // 敏感词扫描器：NoteModule 装配提供；单元测试可省略，省略时跳过内容安全前置拦截。
    @Optional()
    @Inject(SENSITIVE_WORD_MATCHER)
    private readonly sensitiveWords?: SensitiveWordScanner,
    // AI 审核：未装配或未启用时完全不影响发布语义；失败也不会阻断发布。
    @Optional()
    private readonly aiAudit?: AiAuditService,
  ) {}

  /**
   * 按主键读取笔记，不执行可见性或权限检查，仅供已建立相应边界的内部链路调用。
   * @throws BusinessException 不存在时抛出 NOT_FOUND
   */
  async getNote(id: number): Promise<NoteRow> {
    const note = await this.noteRepository.findById(id);
    if (!note) {
      throw BusinessException.notFound("Note not found: " + id);
    }
    return note;
  }

  /**
   * 读取通过可见性门禁的笔记：作者可看自己的任意状态，其他人仅能看 APPROVED+PUBLIC。
   * 不存在或不可见时均抛 NOT_FOUND，避免资源枚举（不返回 403）。
   */
  async getVisibleNote(id: number, viewerId: number | null): Promise<NoteRow> {
    const note = await this.getNote(id);
    const owner = viewerId != null && viewerId === note.user_id;
    if (
      !owner &&
      !(note.status === "APPROVED" && note.visibility === "PUBLIC")
    ) {
      throw BusinessException.notFound("Note not found: " + id);
    }
    return note;
  }

  /** 在单条笔记可见性校验后查询已上传图片和标签，组装详情 DTO。 */
  async getVisibleNoteDetail(
    id: number,
    viewerId: number | null,
  ): Promise<NoteDetailResponse> {
    const note = await this.getVisibleNote(id, viewerId);
    const images =
      await this.noteImageRepository.findByNoteIdInAndStatusOrderBySortOrderAsc(
        [id],
        "UPLOADED",
      );
    const tags = await this.noteTagRepository.findTagsByNoteId(id);
    return noteDetailFrom(note, images, tags);
  }

  /** 查询作者全部笔记，不过滤状态或可见性，仅供作者本人或可信内部链路使用。 */
  async getUserNotes(
    userId: number,
    page: number,
    size: number,
  ): Promise<SpringPage<NoteListItem>> {
    const { rows, total } =
      await this.noteRepository.findByUserIdOrderByCreatedAtDesc(
        userId,
        page,
        size,
      );
    return springPage(
      rows.map((row) => toNoteListItem(row)),
      total,
      page,
      size,
    );
  }

  /**
   * 按查看者决定列表范围；作者看全部，匿名或其他用户仅查询 APPROVED+PUBLIC
   * （已在数据库查询层过滤，避免先取私密记录再内存过滤）。
   */
  async getVisibleUserNotes(
    userId: number,
    viewerId: number | null,
    page: number,
    size: number,
  ): Promise<SpringPage<NoteListItem>> {
    if (viewerId != null && viewerId === userId) {
      return this.getUserNotes(userId, page, size);
    }
    const { rows, total } =
      await this.noteRepository.findByUserIdAndStatusAndVisibilityOrderByCreatedAtDesc(
        userId,
        "APPROVED",
        "PUBLIC",
        page,
        size,
      );
    return springPage(
      rows.map((row) => toNoteListItem(row)),
      total,
      page,
      size,
    );
  }

  /**
   * 在一个数据库事务中写入笔记、标签、图片和审核任务；Kafka 发送在事务提交后
   * 执行，事务回滚时不会发出事件（与 Java 事务同步语义一致）。
   *
   * @throws BusinessException 标题、数量或可见性不符合业务约束时抛出
   */
  async createNote(
    userId: number,
    title: string,
    content: string | null,
    categoryId: number | null,
    visibility: string | null,
    tags: Array<string | null> | null,
    imageMaps: Array<Record<string, string>> | null,
  ): Promise<NoteRow> {
    this.validateCreate(title, content, tags, imageMaps, visibility);
    // 内容安全前置拦截：命中敏感词直接拒绝，违规内容不进入库表与审核队列。
    this.rejectSensitiveContent(title, content, tags);
    const now = new Date();
    const note: Insertable<NoteTable> = {
      user_id: userId,
      title: this.sanitizeText(title, MAX_TITLE_LENGTH),
      content: this.sanitizeText(content, MAX_CONTENT_LENGTH),
      visibility: this.normalizeVisibility(visibility),
      status: DEFAULT_STATUS,
      category_id: categoryId,
      created_at: now,
      updated_at: now,
    };
    const saved = await this.db.transaction().execute(async (trx) => {
      const saved = await this.noteRepository.save(note, trx);

      if (tags != null && tags.length > 0) {
        for (const tag of tags) {
          const cleanTag = this.sanitizeText(tag, MAX_TAG_LENGTH);
          if (cleanTag.length === 0) {
            continue;
          }
          await this.noteTagRepository.save(
            { note_id: saved.id, tag: cleanTag },
            trx,
          );
        }
      }
      let sort = 0;
      if (imageMaps != null && imageMaps.length > 0) {
        for (const imageMap of imageMaps) {
          const url = imageMap["url"];
          if (url == null || url.length === 0) {
            continue;
          }
          let width: number | null = null;
          let height: number | null = null;
          try {
            new URL(url);
            if (url.length > MAX_IMAGE_URL_LENGTH) {
              continue;
            }
            if (imageMap["width"] != null) {
              width = NoteService.parseIntStrict(imageMap["width"]);
            }
            if (imageMap["height"] != null) {
              height = NoteService.parseIntStrict(imageMap["height"]);
            }
          } catch {
            continue;
          }
          await this.noteImageRepository.save(
            {
              note_id: saved.id,
              url,
              width,
              height,
              sort_order: sort,
              status: "UPLOADED",
              created_at: new Date(),
            },
            trx,
          );
          sort += 1;
        }
      }
      await this.createAuditTask(saved.id, trx);
      // 事件与业务写入同一事务：提交成功即保证 note_created 一定被投递，
      // 不会再出现「笔记已入库、索引事件随进程崩溃丢失」的窗口。
      await this.outbox.enqueue(trx, {
        topic: "note_created",
        messageKey: String(saved.id),
        aggregateId: saved.id,
        payload: {
          noteId: saved.id,
          userId: saved.user_id,
          status: saved.status,
          title: saved.title,
        },
      });
      return saved;
    });
    // AI 审核在事务提交后执行：写风险分/结论，必要时按配置自动分流。
    // 返回的笔记可能是自动裁决后的新状态，事件必须以最新状态发出。
    const ratified = await this.applyAiAudit(
      saved,
      title,
      content,
      tags,
      imageMaps,
    );
    // note_created 只带 noteId，消费者会回读数据库拿最新快照，因此它已覆盖建索引；
    // 这里补一条状态事件是为了把最终状态（可能是 AI 审核改写的）同步给行为域等下游。
    // 它是补充通知而非主写入：outbox 落库失败时只告警，不能让已成功的发布会返回 500——
    // 那样用户重试就会重复发笔记，而索引本身仍会被 note_created 修正。
    try {
      await this.publishStatusChanged(ratified);
    } catch (e) {
      console.warn(
        `[note] failed to enqueue status event for note ${ratified.id}: ${toErrorMessage(e)}`,
      );
    }
    return ratified;
  }

  /**
   * 触发 AI 审核并返回可能被自动裁决更新的笔记。
   *
   * <p>未装配 AI 审核、未启用、提供者无法判定或任何异常时原样返回传入笔记，
   * 因此本方法对既有发布链路是零影响的旁路增强。
   */
  private async applyAiAudit(
    note: NoteRow,
    title: string,
    content: string | null,
    tags: Array<string | null> | null,
    imageMaps: Array<Record<string, string>> | null,
  ): Promise<NoteRow> {
    if (this.aiAudit == null) return note;
    try {
      const verdict = await this.aiAudit.reviewNote({
        noteId: note.id,
        title: note.title ?? title,
        content: note.content ?? content ?? "",
        tags: (tags ?? [])
          .map((tag) => this.sanitizeText(tag, MAX_TAG_LENGTH))
          .filter((tag) => tag.length > 0),
        imageCount: (imageMaps ?? []).filter(
          (image) => (image["url"] ?? "").length > 0,
        ).length,
      });
      if (verdict == null) return note;
      // 自动分流会改状态，重新读取一次保证事件与返回体都反映最新审核结果。
      return (await this.noteRepository.findById(note.id)) ?? note;
    } catch (err) {
      console.warn("[ai-audit] create-note review skipped: " + String(err));
      return note;
    }
  }

  /**
   * 更新数据库状态并写入状态事件。两者在同一事务内完成：
   * 事件不再是提交后的尽力通知，而是与状态变更同生共死。
   * 本方法本身不校验管理员角色。
   */
  async updateNoteStatus(id: number, status: string): Promise<void> {
    const normalizedStatus = this.normalizeStatus(status);
    const note = await this.getNote(id);
    await this.db.transaction().execute(async (trx) => {
      const updated = await this.noteRepository.save(
        {
          ...note,
          status: normalizedStatus,
        },
        trx,
      );
      await this.outbox.enqueue(trx, {
        topic: "note_status_changed",
        messageKey: String(updated.id),
        aggregateId: updated.id,
        payload: {
          noteId: updated.id,
          userId: updated.user_id,
          status: updated.status,
        },
      });
    });
  }

  /** 分页查询所有 APPROVED 笔记；不附加 PUBLIC 条件，调用方不得直接用于匿名推荐结果。 */
  async getApprovedNotes(
    page: number,
    size: number,
  ): Promise<PageResult<NoteRow>> {
    return this.noteRepository.findByStatusOrderByCreatedAtDesc(
      "APPROVED",
      page,
      size,
    );
  }

  /** 查询最近 30 条 APPROVED 笔记；同样不附加可见性条件，仅供可信内部链路使用。 */
  async getTop30ApprovedNotes(): Promise<NoteRow[]> {
    return this.noteRepository.findTop30ByStatusOrderByCreatedAtDesc(
      "APPROVED",
    );
  }

  /** 在持久化前执行无法完全依赖控制器 DTO 的防御性约束，保护非 HTTP 调用入口。 */
  private validateCreate(
    title: string,
    content: string | null,
    tags: Array<string | null> | null,
    images: Array<Record<string, string>> | null,
    visibility: string | null,
  ): void {
    if (title == null || title.trim().length === 0) {
      throw BusinessException.badRequest("Title required");
    }
    if (images != null && images.length > MAX_IMAGE_COUNT) {
      throw BusinessException.badRequest("Too many images");
    }
    if (tags != null && tags.length > MAX_TAG_COUNT) {
      throw BusinessException.badRequest("Too many tags");
    }
    this.normalizeVisibility(visibility);
  }

  /** 将 null 变为空串、合并空白并截断到数据库字段上限，避免不同入口产生格式差异。 */
  private sanitizeText(s: string | null, maxLen: number): string {
    if (s == null) {
      return "";
    }
    const t = s.trim().replace(/\s+/g, " ");
    return t.length > maxLen ? t.substring(0, maxLen) : t;
  }

  /** 规范化可见性并拒绝未知枚举值，空值使用公开默认值。 */
  private normalizeVisibility(v: string | null): string {
    if (v == null || v.trim().length === 0) {
      return DEFAULT_VISIBILITY;
    }
    const n = v.trim().toUpperCase();
    if (!ALLOWED_VISIBILITIES.has(n)) {
      throw BusinessException.badRequest("Invalid visibility");
    }
    return n;
  }

  /** 规范化审核状态；与可见性不同，空状态不具有安全的默认含义，必须拒绝。 */
  private normalizeStatus(s: string | null): string {
    if (s == null || s.trim().length === 0) {
      throw BusinessException.badRequest("Status required");
    }
    const n = s.trim().toUpperCase();
    if (!ALLOWED_STATUSES.has(n)) {
      throw BusinessException.badRequest("Unsupported status: " + s);
    }
    return n;
  }

  /**
   * 发布前敏感词校验：只检查标题、正文与标签，命中即拒绝。
   * 不回显命中词，避免把词表当作反馈通道泄露给提交方。
   *
   * @throws BusinessException 命中任一敏感词时抛出 400
   */
  private rejectSensitiveContent(
    title: string,
    content: string | null,
    tags: Array<string | null> | null,
  ): void {
    if (this.sensitiveWords == null) return;
    const hits = this.sensitiveWords.scan(title, content, ...(tags ?? []));
    if (hits.length > 0) {
      throw BusinessException.badRequest("内容包含敏感词，发布已被拦截");
    }
  }

  /** 在当前数据库事务中插入审核任务；失败会使笔记、图片和标签一并回滚。 */
  private async createAuditTask(
    noteId: number,
    trx: Kysely<DB>,
  ): Promise<void> {
    await trx
      .insertInto("audit_task")
      .values({
        target_type: "NOTE",
        target_id: noteId,
        status: DEFAULT_STATUS,
        queue_level: "NORMAL",
      })
      .execute();
  }

  /**
   * 补记一条状态事件。用于 AI 审核改写状态这类「业务事务提交后才知道最终值」的场景：
   * 此时已无法并入原事务，但仍写 outbox 而不是直接发 Kafka，事件依旧不会丢
   * （只是投递延迟由 relay 决定，而不是随请求立即发出）。
   */
  private async publishStatusChanged(note: NoteRow): Promise<void> {
    await this.outbox.enqueue(this.db, {
      topic: "note_status_changed",
      messageKey: String(note.id),
      aggregateId: note.id,
      payload: {
        noteId: note.id,
        userId: note.user_id,
        status: note.status,
      },
    });
  }

  /** 严格整数解析（对应 Java Integer.parseInt 的失败语义：解析失败跳过该图片）。 */
  private static parseIntStrict(s: string): number {
    if (!/^[+-]?\d+$/.test(s)) {
      throw new TypeError("Not an integer: " + s);
    }
    return Number(s);
  }
}
