/**
 * @file admin-audit.service.ts
 * @brief 审核任务服务：抢占式认领 PENDING 任务并在事务内推进关联笔记状态。
 * @description 核心不变量：UPDATE ... WHERE status='PENDING' 的抢占影响行数为 0 时必须以 409 拒绝且绝不推进笔记状态（防止双审）。approve 通过 NoteService（owning service）在事务内改笔记状态并撤销作者会话；reject 仅记录原因。事务边界在本服务内，facade 不承担事务。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import { AdminNoteService } from "./admin-note.service";

/**
 * 审核队列、审核任务和审核状态迁移的 owner（对应 Java AdminAuditService）。
 * 原子抢占 + 笔记联动更新在同一事务中完成；第二位审核者更新零行时返回冲突，绝不推进笔记。
 */
@Injectable()
export class AdminAuditService {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    private readonly noteService: AdminNoteService,
  ) {}

  /** 返回数据库审核统计和 Redis 一级队列长度；数据库统计异常时仅该部分降级为零。 */
  async getAuditQueue(): Promise<Record<string, unknown>> {
    const queue: Record<string, unknown> = {};
    try {
      const pending = await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM audit_task WHERE status='PENDING'",
      );
      const reviewedToday = await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM audit_task WHERE reviewed_at >= CURRENT_DATE",
      );
      queue.pending = pending ?? 0;
      queue.reviewedToday = reviewedToday ?? 0;
    } catch (err) {
      // 数据库统计异常时仅该部分降级为零（既有语义）；记录告警便于观测数据库不可用。
      console.warn(
        "[admin] audit queue stats query failed, degraded to 0:",
        toErrorMessage(err),
      );
      queue.pending = 0;
      queue.reviewedToday = 0;
    }
    queue.realtimePending = await this.redis.llen("audit:queue:LEVEL_1");
    return queue;
  }

  /** 分页读取审核任务；保留现有 status、LIMIT 和 OFFSET 参数语义。 */
  async getAuditTasks(
    page: number,
    size: number,
    status: string | null | undefined,
  ): Promise<Record<string, unknown>> {
    const where = status != null && status !== "all" ? " WHERE status = ?" : "";
    const countSql = "SELECT COUNT(*) FROM audit_task" + where;
    const querySql =
      "SELECT * FROM audit_task" +
      where +
      " ORDER BY created_at DESC LIMIT ? OFFSET ?";
    let total: number | null;
    let tasks: Record<string, unknown>[];
    if (status != null && status !== "all") {
      total = await this.executor.queryForObject<number>(countSql, [status]);
      tasks = await this.executor.queryForList<Record<string, unknown>>(
        querySql,
        [status, size, page * size],
      );
    } else {
      total = await this.executor.queryForObject<number>(countSql);
      tasks = await this.executor.queryForList<Record<string, unknown>>(
        querySql,
        [size, page * size],
      );
    }
    return { items: tasks, total: total ?? 0, page, size };
  }

  /** 原子抢占 PENDING 审核任务；笔记目标通过 owning service 在同一事务中更新。 */
  async reviewAuditTask(
    taskId: number,
    reviewerId: number,
    decision: string | null | undefined,
    comment: string | null | undefined,
  ): Promise<void> {
    const normalizedDecision = (decision ?? "").trim().toLowerCase();
    if (normalizedDecision !== "approve" && normalizedDecision !== "reject") {
      throw BusinessException.badRequest("Decision must be approve or reject");
    }
    const status = normalizedDecision === "approve" ? "APPROVED" : "REJECTED";
    // 事务内只写库；事件收集到数组里，等提交成功后再发——消费者会回读数据库，
    // 提交前发事件会让它读到旧状态并跳过/误删索引。
    const statusEvents: Array<{ noteId: number; status: string }> = [];
    await this.executor.transaction(async (tx) => {
      const tasks = await tx.queryForList<Record<string, unknown>>(
        "SELECT target_type, target_id FROM audit_task WHERE id = ?",
        [taskId],
      );
      if (tasks.length === 0) {
        throw BusinessException.notFound("Audit task not found");
      }
      const claimed = await tx.update(
        "UPDATE audit_task SET status=?, reviewer_id=?, review_comment=?, reviewed_at=NOW() WHERE id=? AND status='PENDING'",
        [status, reviewerId, comment, taskId],
      );
      if (claimed !== 1) {
        throw BusinessException.conflict(
          "Audit task has already been reviewed",
        );
      }
      const task = tasks[0];
      // 上方 length===0 已抛 notFound，此处守卫仅为满足 noUncheckedIndexedAccess。
      if (task == null) {
        throw BusinessException.notFound("Audit task not found");
      }
      if (task.target_type === "NOTE") {
        const noteId = toLong(task.target_id);
        await this.noteService.updateNoteStatusWithin(tx, noteId, status);
        statusEvents.push({ noteId, status });
      }
    });
    for (const event of statusEvents) {
      await this.noteService.publishStatusChanged(event.noteId, event.status);
    }
    console.info(
      `Audit task ${taskId} reviewed by ${reviewerId}: ${decision} - ${comment}`,
    );
  }
}

function toLong(value: unknown): number {
  if (value == null) {
    throw BusinessException.badRequest("target_id is required");
  }
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(String(value));
  if (!Number.isFinite(parsed)) {
    throw BusinessException.badRequest("target_id is invalid");
  }
  return parsed;
}
