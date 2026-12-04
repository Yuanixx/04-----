/**
 * @file favorite.service.ts
 * @brief 收藏服务：toggle 收藏、列表过滤分页、删除幂等与收藏夹管理。
 * @description 关键不变量：①公开笔记复核在事务内进行（缺失/非公开一律 404 防枚举）；②advisory lock 按 favorite namespace + Java long 哈希串行化同对并发 toggle；③collect_count 用 COALESCE/GREATEST 保证非负；④提交后同步 Redis 标量计数并发送 collect_event（Redis 失败仅告警不阻断，Kafka 未装配降级 warn）。删夹与 folder_id=0 重置在同一事务内完成。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { acquireRelationLock } from "../../common/utils/relation-lock";
import type { SqlExecutor } from "../../db/sql-executor";
import { SQL_EXECUTOR } from "../../db/sql-executor";
import { KafkaPublisher } from "../../kafka/kafka-publisher";
import { NoteRepository } from "../../note/repository/note.repository";
import { springPage, type SpringPage } from "../../note/dto/spring-page";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import type { FavoriteFolder } from "../domain/favorite-folder";
import { toFavoriteFolder } from "../domain/favorite-folder";
import type {
  FavoriteListItem,
  FavoriteNoteRow,
} from "../dto/favorite-list-item";
import { toFavoriteListItem } from "../dto/favorite-list-item";

/**
 * 收藏业务服务。以 PostgreSQL 为事实源：toggle/删除在事务级 advisory lock（namespace
 * 'favorite'）下写删 user_favorite，并在同一事务内维护 note.collect_count 计数列
 * （grep 确认该列目前没有其他维护者）；数据库提交后才同步 Redis 标量计数并提交
 * collect_event。Redis 同步异常被记录并吞掉；Kafka 未装配时跳过。
 * 收藏夹只写数据库；文件夹列表的 note_count 用 user_favorite 实时 COUNT。
 */
@Injectable()
export class FavoriteService {
  constructor(
    // SqlExecutor 抽象统一"单连接"与"事务"两种执行方式，测试时可整体 mock。
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    // Redis 仅用于收藏计数的标量缓存（key: note:{id}:collect_count），非事实源。
    @Inject(REDIS) private readonly redis: RedisClient,
    // NoteRepository 提供公开笔记（APPROVED+PUBLIC）的存在性组合查询。
    private readonly noteRepository: NoteRepository,
    // Kafka 发布器为可选依赖：@Optional 允许在未装配 Kafka 的环境下照常启动。
    @Optional()
    @Inject(KafkaPublisher)
    private readonly kafkaPublisher?: KafkaPublisher,
  ) {}

  /**
   * 在事务级 advisory lock 保护下切换收藏关系，复合主键和锁共同防止并发重复写入。
   * 事务内同步维护 note.collect_count（+1/-1，不低于 0）并计算数据库最新计数；
   * Redis 标量计数和 collect_event 仅在提交后处理。
   *
   * @param folderId 收藏夹 ID；null/0 表示默认收藏夹（folder_id=0），提供时校验属于当前用户
   * @return 本次变为已收藏（favorited=true）或取消收藏（favorited=false），以及数据库中的最新计数
   */
  async toggleFavorite(
    userId: number,
    noteId: number | null,
    folderId: number | null,
  ): Promise<{ favorited: boolean; count: number }> {
    // 入参门禁：userId/noteId 必须为正整数，非法直接 400，不进入事务。
    this.requireIds(userId, noteId);
    // 经 requireIds 后 noteId 必非空，此处收窄类型供后续 SQL 使用。
    const targetNoteId = noteId as number;
    // 解析目标收藏夹：null/0 → 默认收藏夹（folder_id=0）；显式提供时校验归属，防越权挂载。
    const targetFolderId = await this.resolveFolderId(userId, folderId);
    let favorited = false;
    let count = 0;
    // "复核-加锁-删/插-改计数-算总数"必须在同一事务内完成，保证原子性。
    await this.executor.transaction(async (tx) => {
      // 事务内复核笔记仍为 APPROVED+PUBLIC，关闭"先检查后写入"之间的 TOCTOU 窗口。
      await this.requirePublicNoteInTx(tx, targetNoteId);
      // 事务级 advisory lock：以 (userId,noteId) 关系为粒度串行化并发 toggle，
      // 与 user_favorite 复合主键双重防重，杜绝重复插入与计数错乱。
      await acquireRelationLock(tx, "favorite", userId, targetNoteId);
      // 判断当前用户是否已收藏该笔记，决定本次 toggle 是添加还是移除。
      const existed =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM user_favorite WHERE user_id=? AND note_id=?",
          [userId, targetNoteId],
        )) ?? 0;
      if (existed > 0) {
        // 已收藏 → 本次为取消收藏：删除收藏关系。
        await tx.update(
          "DELETE FROM user_favorite WHERE user_id=? AND note_id=?",
          [userId, targetNoteId],
        );
        // 同步递减笔记收藏计数；GREATEST(...,0) 兜底，防止历史脏数据导致负数。
        await tx.update(
          "UPDATE note SET collect_count = GREATEST(COALESCE(collect_count, 0) - 1, 0) WHERE id = ?",
          [targetNoteId],
        );
        favorited = false;
      } else {
        // 未收藏 → 本次为添加收藏；folder_id 为解析后的目标夹（0 表示默认夹）。
        await tx.update(
          "INSERT INTO user_favorite (user_id, note_id, folder_id, created_at) VALUES (?, ?, ?, NOW())",
          [userId, targetNoteId, targetFolderId],
        );
        // 同步递增计数；COALESCE 兼容历史数据中 collect_count 为 NULL 的行。
        await tx.update(
          "UPDATE note SET collect_count = COALESCE(collect_count, 0) + 1 WHERE id = ?",
          [targetNoteId],
        );
        favorited = true;
      }
      // 事务内读取最终计数，作为 Redis 标量缓存的权威值（写绝对值而非增量，天然幂等）。
      count =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM user_favorite WHERE note_id=?",
          [targetNoteId],
        )) ?? 0;
    });
    // 数据库已提交才同步 Redis 计数与 Kafka collect_event；失败不影响本次请求结果。
    await this.afterCommit(async () => {
      await this.syncCollectCacheAndEvent(
        userId,
        targetNoteId,
        favorited,
        count,
      );
    });
    return { favorited, count };
  }

  /** 移除当前用户对指定笔记的收藏；不存在时幂等返回成功，且不触发任何副作用。 */
  async removeFavorite(userId: number, noteId: number | null): Promise<void> {
    this.requireIds(userId, noteId);
    const targetNoteId = noteId as number;
    let removed = false;
    let count = 0;
    // 删除同样走事务 + 关系锁：与并发 toggle 同一关系时互斥，避免读到中间态。
    await this.executor.transaction(async (tx) => {
      await acquireRelationLock(tx, "favorite", userId, targetNoteId);
      // 返回受影响行数：0 表示本来就没收藏，走幂等分支。
      const deleted = await tx.update(
        "DELETE FROM user_favorite WHERE user_id=? AND note_id=?",
        [userId, targetNoteId],
      );
      if (deleted > 0) {
        removed = true;
        // 真正删除了关系才递减计数并重算总数；GREATEST 兜底不为负。
        await tx.update(
          "UPDATE note SET collect_count = GREATEST(COALESCE(collect_count, 0) - 1, 0) WHERE id = ?",
          [targetNoteId],
        );
        count =
          (await tx.queryForObject<number>(
            "SELECT COUNT(*) FROM user_favorite WHERE note_id=?",
            [targetNoteId],
          )) ?? 0;
      }
    });
    // 幂等设计：没有实际删除就不触发 Redis/Kafka 副作用，避免重复 remove 事件干扰下游。
    if (removed) {
      await this.afterCommit(async () => {
        await this.syncCollectCacheAndEvent(userId, targetNoteId, false, count);
      });
    }
  }

  /** 当前用户收藏列表：只返回 APPROVED+PUBLIC 的笔记，按收藏时间倒序，Spring Page 结构。 */
  async getFavorites(
    userId: number,
    page: number,
    size: number,
  ): Promise<SpringPage<FavoriteListItem>> {
    // 主查询：JOIN note 过滤出 APPROVED+PUBLIC 的可见笔记，按收藏时间倒序 LIMIT/OFFSET 分页。
    const rows = await this.executor.queryForList<FavoriteNoteRow>(
      `SELECT n.*, f.created_at AS favorited_at
       FROM user_favorite f JOIN note n ON n.id = f.note_id
       WHERE f.user_id=? AND n.status='APPROVED' AND n.visibility='PUBLIC'
       ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
      [userId, size, page * size],
    );
    // 总数用相同过滤条件单独 COUNT，供 Spring Page 计算 totalPages/first/last 等元信息。
    const total =
      (await this.executor.queryForObject<number>(
        `SELECT COUNT(*) FROM user_favorite f JOIN note n ON n.id = f.note_id
         WHERE f.user_id=? AND n.status='APPROVED' AND n.visibility='PUBLIC'`,
        [userId],
      )) ?? 0;
    // 行对象转响应 DTO（snake_case → camelCase + ISO 时间字符串）后包成 Spring Page。
    return springPage(rows.map(toFavoriteListItem), total, page, size);
  }

  /** 指定笔记在 PostgreSQL 事实表中的收藏数，不读取 Redis。 */
  async getFavoriteCount(noteId: number | null): Promise<number> {
    const targetNoteId = noteId as number;
    // 先校验笔记存在且公开：非公开笔记一律 404，防止通过计数接口探测私密内容。
    await this.requirePublicNote(targetNoteId);
    // 直接 COUNT 事实表 user_favorite，作为与 Redis 缓存核对的权威口径。
    return (
      (await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM user_favorite WHERE note_id=?",
        [targetNoteId],
      )) ?? 0
    );
  }

  // ── 收藏夹 ──

  /** 创建收藏夹；同用户重名返回 409。返回创建的文件夹（note_count=0）。 */
  async createFolder(
    userId: number,
    name: string | null,
    description: string | null,
    isPublic: boolean | null,
  ): Promise<FavoriteFolder> {
    // 名称规范化：trim + 非空 + ≤50 字符，不合法抛 400。
    const normalized = this.requireFolderName(name);
    // 重名校验：同一用户内 name 唯一，命中即 409；应用层先查，不等数据库约束报错。
    const existed =
      (await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM favorite_folder WHERE user_id=? AND name=?",
        [userId, normalized],
      )) ?? 0;
    if (existed > 0) {
      throw BusinessException.conflict("Folder name already exists");
    }
    // RETURNING * 直接取回插入行，省一次回查；isPublic 未传时落库 false（默认私有）。
    const row = await this.executor.queryForMap(
      `INSERT INTO favorite_folder (user_id, name, description, is_public, created_at, updated_at)
       VALUES (?, ?, ?, ?, NOW(), NOW()) RETURNING *`,
      [userId, normalized, description ?? null, isPublic ?? false],
    );
    // snake_case 查询行转领域实体返回给控制器。
    return toFavoriteFolder(row ?? {});
  }

  /** 当前用户的收藏夹列表，按创建时间倒序；note_count 为 user_favorite 实时 COUNT。 */
  async getFolders(userId: number  ): Promise<FavoriteFolder[]> {
    // LEFT JOIN user_favorite 聚合每个文件夹的真实收藏数：空夹 COUNT 结果为 0 而非 NULL；
    // GROUP BY ff.id 保证聚合按文件夹分组；按创建时间倒序展示。
    const rows = await this.executor.queryForList<Record<string, unknown>>(
      `SELECT ff.id, ff.user_id, ff.name, ff.description, ff.cover_url, ff.is_public,
              ff.created_at, ff.updated_at,
              COUNT(uf.note_id) AS note_count
       FROM favorite_folder ff
       LEFT JOIN user_favorite uf ON uf.folder_id = ff.id
       WHERE ff.user_id=?
       GROUP BY ff.id
       ORDER BY ff.created_at DESC`,
      [userId],
    );
    return rows.map(toFavoriteFolder);
  }

  /** 更新收藏夹；只更新提供的字段。文件夹不存在或不属于当前用户返回 404。 */
  async updateFolder(
    userId: number,
    folderId: number | null,
    name: string | null,
    description: string | null | undefined,
    isPublic: boolean | null | undefined,
  ): Promise<FavoriteFolder> {
    // folderId 必须为正整数，否则按"文件夹不存在"返回 404（与归属失败同口径）。
    const targetFolderId = this.requireFolderId(folderId);
    // 归属校验：id + user_id 联合过滤，别人的文件夹等同不存在，统一 404 不泄露存在性。
    const folder = await this.executor.queryForMap(
      "SELECT * FROM favorite_folder WHERE id=? AND user_id=?",
      [targetFolderId, userId],
    );
    if (!folder) {
      throw BusinessException.notFound("Folder not found");
    }
    // 动态拼装 SET 子句：只更新请求中明确提供的字段，未提供的不动。
    const sets: string[] = [];
    const params: unknown[] = [];
    if (name != null) {
      // name 提供（非 null）才更新，且需再次走规范化校验（trim/非空/长度）。
      const normalized = this.requireFolderName(name);
      sets.push("name=?");
      params.push(normalized);
    }
    // description/isPublic 用 !== undefined 判断三态：显式 null 表示清空/覆盖，未传表示不动。
    if (description !== undefined) {
      sets.push("description=?");
      params.push(description);
    }
    if (isPublic !== undefined) {
      sets.push("is_public=?");
      params.push(isPublic);
    }
    // 没有任何可更新字段时直接返回原实体，避免无意义的空 UPDATE。
    if (sets.length === 0) {
      return toFavoriteFolder(folder);
    }
    // 追加 WHERE 参数执行更新；RETURNING * 取回最新行，updated_at 由 SQL 内 NOW() 刷新。
    params.push(targetFolderId);
    const row = await this.executor.queryForMap(
      `UPDATE favorite_folder SET ${sets.join(", ")}, updated_at=NOW() WHERE id=? RETURNING *`,
      params,
    );
    return toFavoriteFolder(row ?? {});
  }

  /** 删除收藏夹，并把该文件夹下的 user_favorite.folder_id 重置为 0（事务内）；文件夹不存在或不属于当前用户返回 404。 */
  async deleteFolder(userId: number, folderId: number | null  ): Promise<void> {
    // folderId 非法（null/非正数）按 404 处理，与"文件夹不存在"保持同一对外口径。
    const targetFolderId = this.requireFolderId(folderId);
    // 先做归属校验再进事务：不存在或不属于当前用户统一 404。
    const folder = await this.executor.queryForMap(
      "SELECT id FROM favorite_folder WHERE id=? AND user_id=?",
      [targetFolderId, userId],
    );
    if (!folder) {
      throw BusinessException.notFound("Folder not found");
    }
    // 两步必须同事务：删夹的同时把夹内收藏关系的 folder_id 重置为 0（挪回默认收藏夹），
    // 避免 user_favorite.folder_id 悬挂指向已删除的文件夹。
    await this.executor.transaction(async (tx) => {
      await tx.update("DELETE FROM favorite_folder WHERE id=?", [
        targetFolderId,
      ]);
      await tx.update(
        "UPDATE user_favorite SET folder_id=0 WHERE folder_id=?",
        [targetFolderId],
      );
    });
  }

  // ── 私有辅助 ──

  /** 提交 Kafka 发送但不等待 broker 结果；未装配时降级为日志，不提供重试或 DLQ。 */
  private async sendKafka(
    topic: string,
    key: string,
    payload: string,
  ): Promise<void> {
    // KafkaPublisher 是可选依赖：未装配（精简部署/部分测试）时降级为告警日志并跳过发送。
    if (!this.kafkaPublisher) {
      console.warn(`KafkaTemplate unavailable, skipped event topic=${topic}`);
      return;
    }
    // fire-and-forget：与 Java KafkaTemplate 一致，broker 延迟不计入用户请求耗时。
    void this.kafkaPublisher.send(topic, key, payload);
  }

  /** 提交后同步 Redis 标量收藏计数（绝对 count）；Redis 失败被吞掉，但随后仍尝试发送事件。 */
  private async syncCollectCacheAndEvent(
    userId: number,
    noteId: number,
    favorited: boolean,
    count: number,
  ): Promise<void> {
    try {
      // 用事务内统计出的绝对计数覆盖 Redis 标量 key：写绝对值天然幂等，可安全补偿。
      await this.redis.set("note:" + noteId + ":collect_count", String(count));
    } catch (err) {
      // 缓存同步失败只告警不抛出：Redis 只是加速层，PostgreSQL 才是事实源，不能阻断主流程。
      console.warn(
        `Failed to synchronize collect cache noteId=${noteId}:`,
        toErrorMessage(err),
      );
    }
    // 无论 Redis 成败都尝试发事件：下游（推荐/统计）依赖 collect_event 感知收藏变化。
    await this.sendKafka(
      "collect_event",
      String(noteId),
      JSON.stringify({ userId, noteId, action: favorited ? "add" : "remove" }),
    );
  }

  /**
   * 把外部副作用绑定到事务提交之后；事务 resolve 即已提交（Kysely transaction 在回调
   * resolve 后 commit），直接执行回调。回调异常发生在提交之后，不能回滚数据库，与 Java
   * TransactionSynchronization.afterCommit 的日志化处理一致。
   */
  private async afterCommit(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      console.warn(
        "[favorite] afterCommit side-effect failed:",
        toErrorMessage(err),
      );
    }
  }

  /** folderId 提供（非 null 且 >0）时校验属于当前用户且存在，否则 400；null/0 表示默认收藏夹。 */
  private async resolveFolderId(
    userId: number,
    folderId: number | null,
  ): Promise<number> {
    // null/0/负数统一视为"使用默认收藏夹"，落库 folder_id=0。
    if (folderId == null || folderId <= 0) {
      return 0;
    }
    // 显式指定收藏夹时必须存在且属于当前用户，防止把收藏挂到他人文件夹（越权写）。
    const existed =
      (await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM favorite_folder WHERE id=? AND user_id=?",
        [folderId, userId],
      )) ?? 0;
    if (existed === 0) {
      throw BusinessException.badRequest("Folder not found");
    }
    return folderId;
  }

  /** 校验 userId 与目标 ID 均为正整数；任一缺失或非正数抛 400，作为所有写操作的入口门禁。 */
  private requireIds(left: number | null, right: number | null): void {
    // <=0 与 null 同样拒绝：ID 语义上必须为正，防止 0/负数穿透到 SQL 层。
    if (left == null || left <= 0 || right == null || right <= 0) {
      throw BusinessException.badRequest("userId and targetId are required");
    }
  }

  /** 校验收藏夹 ID 为正整数；非法值按"文件夹不存在"返回 404，与归属校验失败同口径。 */
  private requireFolderId(folderId: number | null): number {
    if (folderId == null || folderId <= 0) {
      throw BusinessException.notFound("Folder not found");
    }
    return folderId;
  }

  /**
   * 规范化收藏夹名称：trim 后要求非空且 ≤50 字符（对齐 favorite_folder.name VARCHAR(50)），
   * 返回 trim 后的名称用于落库与重名比较；不合法抛 400。
   */
  private requireFolderName(name: string | null): string {
    // 先判原始值是否为空/纯空白再 trim；错误信息与 Java 基线保持一致。
    if (name == null || name.trim() === "") {
      throw BusinessException.badRequest("Folder name cannot be empty");
    }
    const normalized = name.trim();
    // 长度上限与表结构 VARCHAR(50) 对齐，在应用层提前拦截而不是等数据库报错。
    if (normalized.length > 50) {
      throw BusinessException.badRequest(
        "Folder name must be at most 50 characters",
      );
    }
    return normalized;
  }

  /** 公开收藏入口统一隐藏不存在、待审、拒绝和非公开笔记。 */
  private async requirePublicNote(noteId: number | null): Promise<void> {
    // ID 非法同样按 404 处理，不向外部区分"参数错误"与"不存在"。
    if (noteId == null || noteId <= 0) {
      throw BusinessException.notFound("Note not found");
    }
    // 复用 NoteRepository 组合查询：status=APPROVED 且 visibility=PUBLIC 才对外可见。
    const note = await this.noteRepository.findByIdAndStatusAndVisibility(
      noteId,
      "APPROVED",
      "PUBLIC",
    );
    if (!note) {
      throw BusinessException.notFound("Note not found");
    }
  }

  /** 事务内复核公开笔记，避免检查与写入之间的 TOCTOU 窗口。 */
  private async requirePublicNoteInTx(
    tx: SqlExecutor,
    noteId: number,
  ): Promise<void> {
    // SELECT 1 仅探测存在性，过滤条件与事务外的公开口径完全一致。
    const exists = await tx.queryForObject<number>(
      "SELECT 1 FROM note WHERE id=? AND status='APPROVED' AND visibility='PUBLIC'",
      [noteId],
    );
    if (!exists) {
      throw BusinessException.notFound("Note not found");
    }
  }
}
