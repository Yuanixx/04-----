/**
 * @file behavior-report.service.ts
 * @brief 客户端行为事实写入：点击/停留/分享三类只有客户端能观测到的行为。
 * @description 与曝光事实同构：客户端生成 eventId，服务端按 (user_id, event_id) 唯一索引
 * 做 ON CONFLICT DO NOTHING，重复上报计 duplicate 而不是新增样本。写入前复核笔记可见性，
 * 已下架/私密内容不再产生行为事实，避免负样本被下架内容污染。
 *
 * <p>为什么不复用 Kafka：like/collect/comment 由领域服务在事务提交后投递，消费者统一投影；
 * 而 click/dwell/share 没有生产者，也没有事务边界，直报 + 幂等键是唯一能在无 broker 环境
 * 下验证的路径。本服务只写事实表，不改 Redis 统计，避免与 Kafka 投影重复计数。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../common/utils/errors";
import type { SqlExecutor } from "../db/sql-executor";
import { SQL_EXECUTOR } from "../db/sql-executor";
import {
  CLIENT_BEHAVIOR_TYPES,
  MAX_CLIENT_DWELL_MS,
} from "./dto/behavior-report.request";

/** 单条 INSERT 的最大行数：与 MAX_BEHAVIOR_BATCH 对齐，一批一次往返。 */
const ROWS_PER_STATEMENT = 50;

/** 停留正样本下限：不足 1 秒的停留与曝光重复，不单独成事实。 */
const MIN_CLIENT_DWELL_MS = 1_000;

/**
 * 行为事实列顺序，与 ROW_PLACEHOLDER 严格对应。
 * scene 固定 FEED：本端点只服务信息流卡片上的客户端行为。
 */
const INSERT_PREFIX =
  "INSERT INTO behavior_event (user_id, note_id, event_type, scene, request_id, watch_time, dwell_time, timestamp, event_id) VALUES ";

/** 单行占位符：user/note/type/sessionId/watch/dwell/timestamp/eventId 共 8 个绑定参数。 */
const ROW_PLACEHOLDER = "(?, ?, ?, 'FEED', ?, ?, ?, ?, ?)";

/** 一条待写入的客户端行为事实（DTO 之后的领域形状）。 */
export interface ClientBehaviorEvent {
  eventId: string;
  noteId: number;
  type: string;
  sessionId?: string | null;
  dwellMs?: number | null;
}

/** 上报计数：accepted 是真正新增行数，duplicate 是幂等命中，rejected 是不合法或不可见。 */
export interface ClientBehaviorResult {
  accepted: number;
  duplicate: number;
  rejected: number;
}

/** 经字段自检后的待写行。 */
interface ValidatedBehavior {
  event: ClientBehaviorEvent;
  type: string;
  dwellSeconds: number;
}

/** 客户端行为事实写入器。 */
@Injectable()
export class BehaviorReportService {
  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
  ) {}

  /**
   * 批量写入客户端行为事实。
   *
   * <p>处理顺序：批内 eventId 去重 → 类型/停留自检 → 笔记可见性复核 → 分块幂等插入。
   * 数据库异常只告警并返回已写入计数，不把主链路（详情页/分享按钮）拖垮。
   *
   * @param userId 当前登录用户 ID；匿名调用全部计为 rejected
   * @param events 一批行为事件
   * @returns accepted/duplicate/rejected 计数
   */
  async report(
    userId: number | null,
    events: readonly ClientBehaviorEvent[],
  ): Promise<ClientBehaviorResult> {
    const result: ClientBehaviorResult = {
      accepted: 0,
      duplicate: 0,
      rejected: 0,
    };
    if (userId == null || userId <= 0) {
      result.rejected = events.length;
      return result;
    }

    const seen = new Set<string>();
    const valid: ValidatedBehavior[] = [];
    for (const event of events) {
      if (seen.has(event.eventId)) {
        result.duplicate++;
        continue;
      }
      seen.add(event.eventId);
      const type = String(event.type).trim().toLowerCase();
      if (
        !(CLIENT_BEHAVIOR_TYPES as readonly string[]).includes(type) ||
        !Number.isInteger(event.noteId) ||
        event.noteId <= 0
      ) {
        result.rejected++;
        continue;
      }
      let dwellSeconds = 0;
      if (type === "dwell") {
        const dwellMs = event.dwellMs;
        if (
          dwellMs == null ||
          !Number.isInteger(dwellMs) ||
          dwellMs < MIN_CLIENT_DWELL_MS ||
          dwellMs > MAX_CLIENT_DWELL_MS
        ) {
          result.rejected++;
          continue;
        }
        // 与 Kafka 投影口径一致：停留向下取整到秒。
        dwellSeconds = Math.trunc(dwellMs / 1000);
      }
      valid.push({ event, type, dwellSeconds });
    }
    if (valid.length === 0) {
      return result;
    }

    try {
      const visible = await this.loadVisibleNoteIds(
        valid.map((item) => item.event.noteId),
      );
      const writable = valid.filter((item) =>
        visible.has(item.event.noteId),
      );
      result.rejected += valid.length - writable.length;

      for (let start = 0; start < writable.length; start += ROWS_PER_STATEMENT) {
        const chunk = writable.slice(start, start + ROWS_PER_STATEMENT);
        const placeholders = chunk.map(() => ROW_PLACEHOLDER).join(", ");
        const params: unknown[] = [];
        // 同一批使用同一服务端时间：归因只要求「曝光早于互动」，批内顺序无业务含义。
        const timestamp = new Date();
        for (const item of chunk) {
          params.push(
            userId,
            item.event.noteId,
            item.type,
            item.event.sessionId ?? null,
            item.dwellSeconds,
            item.dwellSeconds,
            timestamp,
            item.event.eventId,
          );
        }
        const written = await this.executor.update(
          INSERT_PREFIX +
            placeholders +
            " ON CONFLICT (user_id, event_id) DO NOTHING",
          params,
        );
        result.accepted += written;
        result.duplicate += chunk.length - written;
      }
    } catch (err) {
      // 事实写入失败不能影响详情页/分享按钮等用户动作；已写入分块的计数保留。
      console.warn(
        "[behavior] client behavior report failed: " + toErrorMessage(err),
      );
    }
    return result;
  }

  /** 复核笔记仍可被公开访问；不可见或已删除的笔记不产生行为事实。 */
  private async loadVisibleNoteIds(
    noteIds: readonly number[],
  ): Promise<Set<number>> {
    const unique = Array.from(new Set(noteIds));
    if (unique.length === 0) {
      return new Set();
    }
    const placeholders = unique.map(() => "?").join(", ");
    const rows = await this.executor.queryForList<{ id: unknown }>(
      "SELECT id FROM note WHERE id IN (" +
        placeholders +
        ") AND status = 'APPROVED' AND visibility = 'PUBLIC'",
      unique,
    );
    return new Set(rows.map((row) => Number(row.id)));
  }
}
