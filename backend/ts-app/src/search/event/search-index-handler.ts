/**
 * @file search-index-handler.ts
 * @brief 搜索索引事件处理器：note_created/status_changed 的建索引/驱逐与 DLQ 重放。
 * @description 故障语义：DLQ 成功持久化后才 acknowledge 原消息；DLQ broker 失败则上抛不 ack。APPROVED 但库中查不到合格记录→删除旧索引文档而非重建；未知状态直接 DLQ 不触碰索引。replayFromDlq 复用核心逻辑，重放失败按 replayAttempts 退避重投、达上限停放到 parked topic，因此毒丸消息不会永久阻塞 DLQ 分区。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import { DB, Db, sql } from "../../db/kysely";
import { NoteDocument } from "../domain/note-document";
import { SearchService } from "../service/search.service";
import { SEARCH_DLQ_SENDER, SearchDlqSender } from "./search-dlq-sender";

/** 手动 ack 边界，对应 Java 的 Spring Acknowledgment。 */
export interface SearchAcknowledgment {
  acknowledge(): void | Promise<void>;
}

/**
 * 终态失败：事件内容本身非法（报文坏、noteId 不合法、状态不在白名单、信封主题不支持），
 * 无论重投多少次都不可能成功。重放时直接停放到 parked topic，不再做退避重试；
 * 与之相对的 DB/ES/broker 异常属于瞬时失败，按 replayAttempts 退避重投。
 */
export class PermanentSearchEventError extends Error {}

/** loadNoteFromDb 原生 SQL 的行结构：列名保持 snake_case，与 SELECT 输出别名一一对应。 */
interface NoteSnapshotRow {
  id: number;
  title: string | null;
  content: string | null;
  user_id: number | null;
  category_id: number | null;
  status: string;
  visibility: string;
  created_at: Date | null;
  /** 相关子查询实时统计，非持久化列。 */
  like_count: number | null;
  comment_count: number | null;
  /** cc_user.nickname，LEFT JOIN 可能无匹配作者。 */
  author_name: string | null;
}

/**
 * 搜索索引消费处理逻辑（可单测，不依赖真实 Kafka），对应 Java SearchIndexConsumer 的业务体。
 * 监听笔记创建和状态事件，并从 PostgreSQL 读取 APPROVED + PUBLIC 快照写入 ES。
 * 该链路没有 outbox 或周期性重建；坏事件和 ES/DB 异常会先写入 search_index_dlq，
 * broker 确认后才确认原 offset。DLQ 消息可由 replayFromDlq 重放回原处理逻辑：
 * 重放失败按 replayAttempts 退避后重新入队，达到上限后停放到 search_index_dlq_parked，
 * 因此单条毒丸消息不会永久阻塞 DLQ 分区。DLQ 仍不能替代可审计的 outbox 与全量对账。
 */
@Injectable()
export class SearchIndexHandler {
  /** 死信队列 topic：坏事件与处理异常先落到这里，broker 确认后才放行原 offset。 */
  static readonly DLQ_TOPIC = "search_index_dlq";
  /**
   * 终态停放 topic：重放连续失败达到 {@code MAX_REPLAY_ATTEMPTS} 后落到这里。
   * 停放本身是“人工处理队列”，不再自动消费，避免毒丸消息（永远无法成功的事件）
   * 在 DLQ 分区上无限重投，把后续所有可重放消息一起堵死。
   */
  static readonly DLQ_PARKED_TOPIC = "search_index_dlq_parked";
  /** 单条消息最多自动重放次数：超过即停放，等待人工定位根因后重置计数重新投递。 */
  static readonly MAX_REPLAY_ATTEMPTS = 3;
  /** 重放退避基数：第 N 次失败后等待 N × 该值再入队，给 ES/PG 短暂恢复窗口。 */
  static readonly REPLAY_BACKOFF_MS = 250;
  /** 合法状态白名单：未知状态视为坏事件进 DLQ，绝不据此误删索引文档。 */
  private static readonly NOTE_STATUSES = new Set([
    "PENDING",
    "APPROVED",
    "REJECTED",
    "DELETED",
  ]);

  constructor(
    private readonly searchService: SearchService,
    @Inject(DB) private readonly db: Db,
    @Inject(SEARCH_DLQ_SENDER) private readonly kafkaTemplate: SearchDlqSender,
  ) {}

  /**
   * 创建事件仅在数据库记录已是 APPROVED + PUBLIC 时建立索引。无效 noteId 与 DB/ES 异常
   * 进入 search_index_dlq；DLQ 失败时保持原消息未确认。
   */
  async onNoteCreated(
    message: string,
    topic: string,
    ack: SearchAcknowledgment,
  ): Promise<void> {
    try {
      await this.processNoteCreated(message);
      // 处理成功才确认 offset；任何异常都已转入下方 DLQ 流程。
      ack.acknowledge();
    } catch (e) {
      // 日志不打印原始消息全文，避免把事件内容（可能含用户笔记信息）写进日志；完整原文保留在 DLQ。
      console.error(
        `Failed to process note_created event: ${toErrorMessage(e)}`,
      );
      await this.deadLetterAndAcknowledge(message, topic, e, ack);
    }
  }

  /**
   * note_created 事件核心处理（不带 DLQ 回写）：数据库记录为 APPROVED + PUBLIC 时建立索引。
   * 无效 noteId 与 DB/ES 异常向上传播，由调用方决定 ack 或进入 DLQ。
   */
  private async processNoteCreated(message: string): Promise<void> {
    // 第一步：解析 JSON 并强制顶层为对象，畸形报文直接抛错走 DLQ。
    const event = parseEventObject(message);
    // 第二步：提取并校验 noteId（JSON 里可能是字符串数字），非法值视为坏事件。
    const noteId = this.toLong(event.noteId);
    if (noteId == null || noteId <= 0) {
      throw new PermanentSearchEventError("noteId must be a positive integer");
    }

    // 第三步：从数据库读取完整笔记信息（事件里只有 noteId，索引需要全量字段）；
    // 记录不存在或尚不满足 APPROVED+PUBLIC 时返回 null，静默跳过不建索引。
    const doc = await this.loadNoteFromDb(noteId);
    if (doc != null) {
      await this.searchService.indexNote(doc);
    }

    console.debug(`Indexed note from event: noteId=${noteId}`);
  }

  /**
   * APPROVED 时重新读数据库并索引公开笔记；记录缺失或非公开时删除旧文档。
   * 已知不可见状态删除，缺失或未知状态进入 DLQ，避免坏事件误删有效索引。
   */
  async onNoteStatusChanged(
    message: string,
    topic: string,
    ack: SearchAcknowledgment,
  ): Promise<void> {
    try {
      await this.processNoteStatusChanged(message);
      // 处理成功才确认 offset；任何异常都已转入下方 DLQ 流程。
      ack.acknowledge();
    } catch (e) {
      // 日志不打印原始消息全文，避免把事件内容（可能含用户笔记信息）写进日志；完整原文保留在 DLQ。
      console.error(
        `Failed to process note_status_changed event: ${toErrorMessage(e)}`,
      );
      await this.deadLetterAndAcknowledge(message, topic, e, ack);
    }
  }

  /**
   * note_status_changed 事件核心处理（不带 DLQ 回写）：APPROVED 时重新读数据库并索引公开笔记；
   * 记录缺失或非公开时删除旧文档。已知不可见状态删除，缺失或未知状态抛错由调用方决定重放或 DLQ。
   */
  private async processNoteStatusChanged(message: string): Promise<void> {
    const event = parseEventObject(message);
    const noteId = this.toLong(event.noteId);
    if (noteId == null || noteId <= 0) {
      throw new PermanentSearchEventError("noteId must be a positive integer");
    }
    // 状态白名单校验：未知状态抛错，交由外层进 DLQ，避免坏事件误删有效索引。
    const status = this.requiredNoteStatus(event.status);

    if (status === "APPROVED") {
      // APPROVED 不直接信任事件内容，而是回读数据库拿最新快照（含计数与标签）。
      const doc = await this.loadNoteFromDb(noteId);
      if (doc != null) {
        await this.searchService.indexNote(doc);
      } else {
        // APPROVED 事件也可能对应私密或已删除记录，必须驱逐旧文档，不能让历史快照继续可见。
        await this.searchService.deleteNote(noteId);
      }
    } else if (["PENDING", "REJECTED", "DELETED"].includes(status)) {
      // 进入不可见状态：从索引移除，保证搜索结果不出现待审/驳回/删除内容。
      await this.searchService.deleteNote(noteId);
    }
  }

  /**
   * 从 {@code search_index_dlq} 重放一条失败消息：解析 DLQ 信封（与行为域一致的
   * {originalTopic, originalMessage, error, timestamp} 格式，另带 replayAttempts），
   * 把 originalMessage 按 originalTopic 重新交给对应核心处理逻辑。
   * 成功则 ack 推进 DLQ offset；失败时不把消息留在原地反复重投——那样单条毒丸消息会
   * 永久阻塞该分区、让后续可重放消息全部饿死——而是交给 {@link retryOrPark}：
   * 带 replayAttempts+1 退避重新入队，达到 {@code MAX_REPLAY_ATTEMPTS} 后停放到
   * {@code search_index_dlq_parked}；信封本身无法解析时直接停放。两种分支都只有在
   * broker 确认后才 ack。
   */
  async replayFromDlq(
    message: string,
    topic: string,
    ack: SearchAcknowledgment,
  ): Promise<void> {
    try {
      // 第一段：解析 DLQ 信封并做类型收窄，字段类型不符一律按空串处理后再显式报错。
      const envelope = parseEventObject(message);
      const originalTopic =
        typeof envelope.originalTopic === "string"
          ? envelope.originalTopic
          : "";
      const originalMessage =
        typeof envelope.originalMessage === "string"
          ? envelope.originalMessage
          : "";
      // 第二段：只允许重放两个已知业务 topic，防止任意 topic 被注入执行。
      if (
        originalTopic !== "note_created" &&
        originalTopic !== "note_status_changed"
      ) {
        throw new PermanentSearchEventError(
          `Unsupported original topic in DLQ: ${originalTopic}`,
        );
      }
      if (originalMessage.length === 0) {
        throw new PermanentSearchEventError(
          "DLQ message missing originalMessage",
        );
      }
      // 第三段：按原始 topic 复用核心处理逻辑，重放与首次消费走完全相同的代码路径。
      if (originalTopic === "note_created") {
        await this.processNoteCreated(originalMessage);
      } else {
        await this.processNoteStatusChanged(originalMessage);
      }
      // 重放成功才推进 DLQ 自身的 offset。
      ack.acknowledge();
      console.debug(
        `Replayed search index DLQ message: topic=${originalTopic}`,
      );
    } catch (e) {
      // 重放失败：日志不打印原文，完整内容随重新入队/停放的消息保留。
      console.error(
        `Failed to replay search index DLQ message: ${toErrorMessage(e)}`,
      );
      await this.retryOrPark(message, e, ack);
    }
  }

  /**
   * 重放失败的收口：未达上限则退避后重新入队（移到队尾，不阻塞其他消息），
   * 达到上限则停放到 {@code search_index_dlq_parked} 等待人工处理；信封本身无法解析时
   * 直接停放（重投不会让它变好）。
   * 两种分支都必须先让 broker 确认新消息，再 ack 原消息；broker 不可用时保持未确认，
   * 由 Kafka 重投保证不丢。人工修复根因后重新投递时需把 replayAttempts 重置为 0。
   */
  private async retryOrPark(
    message: string,
    failure: unknown,
    acknowledgment: SearchAcknowledgment,
  ): Promise<void> {
    // 信封可能本身已损坏：此时连 originalTopic 都取不到，按“原文即原始消息”直接停放——
    // 连信封都解析不出来，重投多少次都不会变好，留在 DLQ 只会占住分区。
    const envelope = tryParseEventObject(message);
    const attempts = Math.max(0, this.toLong(envelope?.replayAttempts) ?? 0);
    const nextAttempts = attempts + 1;
    // 终态失败立即停放；瞬时失败退避重投，达到上限同样停放。
    const parked =
      envelope == null ||
      failure instanceof PermanentSearchEventError ||
      nextAttempts >= SearchIndexHandler.MAX_REPLAY_ATTEMPTS;
    const record = {
      originalTopic:
        typeof envelope?.originalTopic === "string"
          ? envelope.originalTopic
          : "",
      originalMessage:
        typeof envelope?.originalMessage === "string"
          ? envelope.originalMessage
          : message,
      replayAttempts: nextAttempts,
      error: toErrorMessage(failure),
      timestamp: Date.now(),
      parked,
    };
    try {
      if (!parked) {
        // 退避只影响本条消息，线性增长且上限很小，不会显著拉长分区停滞时间。
        await this.delay(SearchIndexHandler.REPLAY_BACKOFF_MS * nextAttempts);
      }
      await this.withTimeout(
        this.kafkaTemplate.send(
          parked
            ? SearchIndexHandler.DLQ_PARKED_TOPIC
            : SearchIndexHandler.DLQ_TOPIC,
          JSON.stringify(record),
        ),
        5000,
      );
      acknowledgment.acknowledge();
    } catch (e) {
      throw new Error("Failed to persist search index DLQ retry", { cause: e });
    }
  }

  /**
   * 先把失败事件及异常摘要发送到 {@code search_index_dlq}，等待 broker 确认后再 ack 原 offset。
   * DLQ 发送或等待失败时不确认原消息，使 Kafka 后续仍可重投，避免索引失败被静默丢失。
   * 5 秒超时对应 Java 的 .get(5, TimeUnit.SECONDS)。
   */
  private async deadLetterAndAcknowledge(
    originalMessage: string,
    originalTopic: string,
    failure: unknown,
    acknowledgment: SearchAcknowledgment,
  ): Promise<void> {
    // 信封结构：保留原始 topic 与完整原文，附错误摘要和时间戳，供人工排查与自动重放；
    // replayAttempts 从 0 起算，由 retryOrPark 递增并在达到上限时停放到 parked topic。
    const deadLetter = {
      originalTopic,
      originalMessage,
      replayAttempts: 0,
      error: toErrorMessage(failure),
      timestamp: Date.now(),
      parked: false,
    };
    try {
      // 限时等待 broker 确认：超时视为 DLQ 写入失败，不 ack 原消息。
      await this.withTimeout(
        this.kafkaTemplate.send(
          SearchIndexHandler.DLQ_TOPIC,
          JSON.stringify(deadLetter),
        ),
        5000,
      );
      acknowledgment.acknowledge();
    } catch (e) {
      throw new Error("Failed to persist search index DLQ event", { cause: e });
    }
  }

  /** 读取 APPROVED + PUBLIC 笔记及作者、标签、互动计数快照。点赞/评论变化本身不会触发刷新。数据库异常由外层写入 DLQ；只有确实查不到合格记录时返回 null。 */
  private async loadNoteFromDb(noteId: number): Promise<NoteDocument | null> {
    // SQL 各子句意图：
    // - WHERE 强制 status='APPROVED' AND visibility='PUBLIC'：与搜索侧 filter 双向对齐，
    //   私密/未过审笔记永远不产生索引快照；
    // - like_count/comment_count 用相关子查询按消费时点统计（互动事件不触发刷新）；
    //   评论只计 status='VISIBLE'，隐藏评论不计入；
    // - LEFT JOIN cc_user 取作者昵称，作者已被删除时 author_name 为 NULL；
    // - ${noteId} 经 Kysely 参数化绑定，无字符串拼接注入风险。
    const result =
      await sql<NoteSnapshotRow>`SELECT n.id, n.title, n.content, n.user_id, n.category_id, n.status, n.visibility, n.created_at, (SELECT COUNT(*) FROM user_like ul WHERE ul.note_id = n.id) AS like_count, (SELECT COUNT(*) FROM comment c WHERE c.note_id = n.id AND c.status = 'VISIBLE') AS comment_count, u.nickname AS author_name FROM note n LEFT JOIN cc_user u ON u.id = n.user_id WHERE n.id = ${noteId} AND n.status = 'APPROVED' AND n.visibility = 'PUBLIC'`.execute(
        this.db,
      );

    // 空结果 = 该笔记不存在或不满足公开已审核条件，返回 null 由上层决定删除旧文档。
    const rows = result.rows;
    if (rows.length === 0) return null;

    const row = rows[0];
    // rows.length > 0 已保证存在，守卫仅为满足 noUncheckedIndexedAccess。
    if (row == null) return null;

    // 标签单独查，因为是一对多
    const tagsResult = await sql<{
      tag: string;
    }>`SELECT tag FROM note_tag WHERE note_id = ${noteId}`.execute(this.db);

    // 组装 ES 快照：数值列统一经 toLong 收窄，时间列统一转 Date，location 恒为 null。
    return {
      id: this.toLong(row.id),
      title: row.title,
      content: row.content,
      userId: this.toLong(row.user_id),
      authorName: row.author_name,
      categoryId: row.category_id != null ? Number(row.category_id) : null,
      tags: tagsResult.rows.map((r) => r.tag),
      status: row.status,
      visibility: row.visibility,
      likeCount: this.nonNegativeLong(row.like_count),
      commentCount: this.nonNegativeLong(row.comment_count),
      createdAt: this.toInstant(row.created_at),
      location: null,
    };
  }

  /** JSON 反序列化后数值可能是 number/string，统一转 number，转不动返 null（对应 Java toLong）。 */
  private toLong(value: unknown): number | null {
    if (value == null) return null;
    if (typeof value === "number") return value;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** 计数列兜底：NULL/非法值归 0，负数钳制为 0，保证 ES 中的计数永远可用于排序。 */
  private nonNegativeLong(value: unknown): number {
    const parsed = this.toLong(value);
    return parsed == null ? 0 : Math.max(0, parsed);
  }

  /** 状态规范化：去空白并统一大写后比对白名单，未知状态抛终态错误（事件将进入 DLQ）。 */
  private requiredNoteStatus(value: unknown): string {
    const status = value == null ? "" : String(value).trim().toUpperCase();
    if (!SearchIndexHandler.NOTE_STATUSES.has(status)) {
      throw new PermanentSearchEventError(`Unsupported note status: ${value}`);
    }
    return status;
  }

  /** 将 pg 返回的 Date 及测试/导入路径可能产生的字符串或时间戳统一转换为 Date；对应 Java toInstant。 */
  private toInstant(value: unknown): Date | null {
    if (value instanceof Date) return value;
    if (typeof value === "string") {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    if (typeof value === "number") return new Date(value);
    return null;
  }

  /** 给 Promise 加超时上限：超时即拒绝，防止 DLQ 发送无限挂起阻塞 Kafka 消费循环。 */
  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("search index DLQ send timed out")),
        ms,
      );
    });
    // 竞速：原 Promise 先完成则取消定时器，避免定时器句柄泄漏。
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** 重放退避等待；定时器 unref，停机时不必等满退避窗口。 */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
    });
  }
}

/** 解析事件 JSON 并校验顶层必须是对象；解析失败或顶层为数组/原始值直接抛终态错误进入 DLQ。 */
function parseEventObject(message: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    // JSON.parse 结果先按 unknown 承接，避免把不可信报文当作已知结构使用。
    parsed = JSON.parse(message);
  } catch (err) {
    // cause 保留底层解析错误细节，外层只看到统一的 Malformed event JSON。
    throw new PermanentSearchEventError("Malformed event JSON", { cause: err });
  }
  // 顶层必须是普通对象：null、数组、原始值都无法承载 noteId/status 字段。
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PermanentSearchEventError("Event must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** 宽松解析：信封本身损坏时用于尽力保留可读字段，解析失败返回 null 而不是抛错。 */
function tryParseEventObject(message: string): Record<string, unknown> | null {
  try {
    return parseEventObject(message);
  } catch {
    return null;
  }
}
