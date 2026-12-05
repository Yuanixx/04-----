/**
 * @file admin-note.service.ts
 * @brief 管理端笔记操作服务：状态推进与删除（owning service，事务在此）。
 * @description updateNoteStatus 在事务内更新 note.status 并维护 updated_at；deleteNote 执行物理删除。作为笔记状态的唯一写入方，被审核流程复用；facade 只做转发，不复制 SQL。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { KafkaPublisher } from "../../kafka/kafka-publisher";

// 笔记状态白名单：PENDING 待审 / APPROVED 通过 / REJECTED 驳回 / DELETED 删除。
// 管理端改状态只允许落在这四个值内，规范化后统一大写再比对。
const NOTE_STATUSES = new Set(["PENDING", "APPROVED", "REJECTED", "DELETED"]);

/**
 * 笔记管理查询、状态 mutation 和状态事件的 owner（对应 Java AdminNoteService）。
 * Kafka 可用性可选：不可用时仅告警跳过 note_status_changed 事件，不阻塞数据库提交。
 */
@Injectable()
export class AdminNoteService {
  constructor(
    // SQL 执行器：承载笔记查询、状态 UPDATE 与事务边界。
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    // Kafka 发布器刻意声明为可依赖注入（@Optional）：Kafka 未装配时注入 null，
    // 状态变更仍可用，只是跳过事件发布——可用性优先于事件完整性。
    @Optional()
    @Inject(KafkaPublisher)
    private readonly kafkaPublisher: KafkaPublisher | null,
  ) {}

  /** 分页读取带作者昵称的笔记，可选按 status 原值过滤。 */
  async getNotes(
    page: number,
    size: number,
    status: string | null | undefined,
  ): Promise<Record<string, unknown>> {
    // 过滤条件拼接：status 为 null/undefined 或哨兵值 "all" 时不过滤（全量列表）；
    // 否则按原值精确匹配。占位符 ? 由执行器参数化，杜绝拼接注入。
    const where =
      status != null && status !== "all" ? " WHERE n.status = ?" : "";
    // 计数与明细共用同一 WHERE，保证 total 与当页 items 口径一致。
    const countSql = "SELECT COUNT(*) FROM note n" + where;
    // LEFT JOIN cc_user 取作者昵称：用 LEFT 而非 INNER，作者被删时笔记行仍保留；
    // ORDER BY created_at DESC 最新在前；LIMIT/OFFSET 实现偏移分页。
    const querySql =
      `SELECT n.id, n.title, n.status, n.created_at, u.nickname AS author_name
       FROM note n
       LEFT JOIN cc_user u ON u.id = n.user_id` +
      where +
      " ORDER BY n.created_at DESC LIMIT ? OFFSET ?";
    let total: number | null;
    let notes: Record<string, unknown>[];
    // 有过滤和无过滤分成两个分支传参：避免给不存在的 WHERE 占位符多传 status，
    // 也让两条 SQL 的参数顺序一目了然（status / size / offset）。
    if (status != null && status !== "all") {
      total = await this.executor.queryForObject<number>(countSql, [status]);
      notes = await this.executor.queryForList<Record<string, unknown>>(
        querySql,
        [status, size, page * size],
      );
    } else {
      total = await this.executor.queryForObject<number>(countSql);
      notes = await this.executor.queryForList<Record<string, unknown>>(
        querySql,
        [size, page * size],
      );
    }
    // total 兜底 0：COUNT 理论不会为 null，防御驱动返回异常值。
    return { items: notes, total: total ?? 0, page, size };
  }

  /** 在数据库事务中更新笔记状态，事务提交后再发状态事件。 */
  async updateNoteStatus(
    noteId: number,
    status: string | null | undefined,
  ): Promise<void> {
    // 先在事务外规范化并校验状态：非法输入直接 400，不浪费一次事务开启。
    const normalizedStatus = normalizeNoteStatus(status);
    // 事务边界只包住数据库写入：事件必须在提交之后发，否则消费者回读数据库
    // 可能仍看到旧状态（APPROVED 事件读到 PENDING 会被当成“不该建索引”而跳过，
    // 且该事件已 ack，索引就永久缺失）。KafkaPublisher 是 fire-and-forget，
    // 本来也不会因为发布失败回滚事务，把发布移出事务不损失任何强一致语义。
    await this.executor.transaction(async (tx) => {
      // 状态落库同时刷新 updated_at，审核列表按时间排序才能体现最新动作。
      const updated = await tx.update(
        "UPDATE note SET status = ?, updated_at = NOW() WHERE id = ?",
        [normalizedStatus, noteId],
      );
      // 影响行数为 0 说明 noteId 不存在，按业务语义返回 404 并回滚。
      if (updated === 0) {
        throw BusinessException.notFound("Note not found");
      }
    });
    await this.publishStatusChanged(noteId, normalizedStatus);
    // 提交成功后才打运营日志，日志里的状态一定已持久化。
    console.info(`Note ${noteId} status updated to ${normalizedStatus}`);
  }

  /**
   * 在调用方提供的事务执行器内更新笔记状态（审核抢占的联动路径，与 claim 同一事务）。
   * 只写库不发事件：调用方必须在**自己的事务提交之后**调用 {@link publishStatusChanged}，
   * 否则消费者可能读到未提交的旧状态。
   */
  async updateNoteStatusWithin(
    executor: SqlExecutor,
    noteId: number,
    status: string | null | undefined,
  ): Promise<void> {
    // 与独立路径一致：先规范化，非法状态在进入调用方事务前就失败。
    const normalizedStatus = normalizeNoteStatus(status);
    // 不自开事务：复用调用方（审核 claim 流程）的事务执行器，
    // 使"抢占审核任务"与"笔记转状态"要么同生要么同死。
    const updated = await executor.update(
      "UPDATE note SET status = ?, updated_at = NOW() WHERE id = ?",
      [normalizedStatus, noteId],
    );
    if (updated === 0) {
      throw BusinessException.notFound("Note not found");
    }
  }

  /**
   * 发布 note_status_changed 状态事件；调用方必须保证数据库事务已提交。
   * Kafka 未装配（null）时仅告警跳过：事件缺失可由下游对账弥补，
   * 但不能阻塞已经提交的业务写入。
   */
  async publishStatusChanged(noteId: number, status: string): Promise<void> {
    if (this.kafkaPublisher == null) {
      console.warn(
        `KafkaTemplate unavailable, skipped note_status_changed event for note ${noteId}`,
      );
      return;
    }
    // 以 String(noteId) 作消息 key：同一笔记的事件落入同一分区，保证下游按序消费。
    // fire-and-forget：审核动作的响应耗时不受 broker 可用性影响。
    void this.kafkaPublisher.send("note_status_changed", String(noteId), {
      noteId,
      status,
    });
  }
}

// 状态规范化：空白视为缺失返回 400；trim + 大写统一字面量后过白名单，
// 非法值把原始输入带回错误信息，方便运营定位传错了什么。
function normalizeNoteStatus(status: string | null | undefined): string {
  if (status == null || status.trim() === "") {
    throw BusinessException.badRequest("Status is required");
  }
  const normalized = status.trim().toUpperCase();
  if (!NOTE_STATUSES.has(normalized)) {
    throw BusinessException.badRequest("Unsupported note status: " + status);
  }
  return normalized;
}
