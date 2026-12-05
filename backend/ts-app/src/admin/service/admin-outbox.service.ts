/**
 * @file admin-outbox.service.ts
 * @brief 搜索事件 outbox 的运维面：积压统计与失败重投。
 * @description relay 会把连续失败的投递标成 FAILED 并停止自动重试，若没有重投入口，这些行
 * 就是死信——索引永久缺失且只能改库。本服务提供只读统计与受控重投（把 FAILED 重置回
 * PENDING 并清零 attempts），使「排障 → 修复 → 重投 → 索引补齐」在管理端闭环。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";

/** outbox 行状态计数；三个状态互斥，合计等于表内总行数。 */
export interface OutboxStats {
  pending: number;
  published: number;
  failed: number;
  /** 最近失败的事件摘要，供运营判断「是整批故障还是单条毒丸」。 */
  recentFailures: Array<Record<string, unknown>>;
}

/** 单次批量重投的默认上限：一次重投太多会把 relay 的单轮预算一次性打满。 */
const DEFAULT_RETRY_LIMIT = 100;
/** 已投递事件的默认保留天数：留够排障窗口，又不让表无限增长。 */
const DEFAULT_PURGE_DAYS = 7;

/**
 * outbox 的只读统计与受控重投。
 * 所有写操作只改状态字段，绝不删除行——失败事件本身就是排障证据。
 */
@Injectable()
export class AdminOutboxService {
  constructor(@Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor) {}

  /** 按状态聚合计数，并附带最近失败事件（最新的在前）。 */
  async getStats(): Promise<OutboxStats> {
    const rows = await this.executor.queryForList<{ status: string; total: number }>(
      "SELECT status, COUNT(*) AS total FROM search_outbox GROUP BY status",
    );
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.status] = Number(row.total ?? 0);
    }
    const recentFailures = await this.executor.queryForList<Record<string, unknown>>(
      `SELECT id, topic, message_key, aggregate_id, attempts, last_error, created_at
       FROM search_outbox
       WHERE status = 'FAILED'
       ORDER BY id DESC
       LIMIT 20`,
    );
    return {
      pending: counts["PENDING"] ?? 0,
      published: counts["PUBLISHED"] ?? 0,
      failed: counts["FAILED"] ?? 0,
      recentFailures,
    };
  }

  /**
   * 重投指定事件：仅当它当前是 FAILED 时才重置，避免把正在投递或已成功的行
   * 拉回队列造成重复消费（虽然消费端幂等，但没有必要制造重复）。
   *
   * @returns 实际被重置的行数（0 表示该 id 不存在或不是 FAILED）
   */
  async retry(id: number): Promise<number> {
    return this.executor.update(
      `UPDATE search_outbox
          SET status = 'PENDING', attempts = 0, available_at = NOW(), last_error = NULL
        WHERE id = ? AND status = 'FAILED'`,
      [id],
    );
  }

  /**
   * 批量重投最近的失败事件，返回重置行数。
   * 按 id 升序取最早的失败——它们最可能是同一次故障造成的，先恢复它们更能验证修复。
   */
  async retryFailed(limit = DEFAULT_RETRY_LIMIT): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw BusinessException.badRequest("limit must be a positive integer");
    }
    return this.executor.update(
      `UPDATE search_outbox
          SET status = 'PENDING', attempts = 0, available_at = NOW(), last_error = NULL
        WHERE id IN (
          SELECT id FROM search_outbox WHERE status = 'FAILED' ORDER BY id LIMIT ?
        )`,
      [limit],
    );
  }

  /**
   * 清理已成功投递且超过保留期的事件，返回删除行数。
   *
   * outbox 是「提交即最终投递」的日志，不是事件归档：`PUBLISHED` 行只会占据表和索引。
   * 只删 PUBLISHED —— `PENDING` 还在等投递、`FAILED` 是排障证据，两者都动不得。
   * 保留期默认 7 天，足够覆盖「某个笔记为什么没进索引」的排查窗口。
   */
  async purgePublished(olderThanDays = DEFAULT_PURGE_DAYS): Promise<number> {
    if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
      throw BusinessException.badRequest(
        "olderThanDays must be a positive integer",
      );
    }
    return this.executor.update(
      `DELETE FROM search_outbox
        WHERE status = 'PUBLISHED'
          AND published_at < NOW() - ?::interval`,
      [`${olderThanDays} days`],
    );
  }
}
