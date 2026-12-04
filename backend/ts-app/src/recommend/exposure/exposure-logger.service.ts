/**
 * @file exposure-logger.service.ts
 * @brief 曝光落库：把每页展示与客户端可视确认的曝光写入 PostgreSQL。
 * @description 两种事实来源严格区分：logPage 写 source='PAGE'（服务端返回即候选曝光），
 * logClientEvents 写 source='CLIENT'（客户端可视区确认，带 event_id 幂等）。训练与负样本
 * 只认 CLIENT；两条路径都采用"尽力而为"语义，写入失败只告警不抛错，绝不让埋点故障拖垮
 * Feed 主链路；匿名曝光不落库（没有稳定分桶身份）。
 */
import { Inject, Injectable } from "@nestjs/common";
import { SQL_EXECUTOR, type SqlExecutor } from "../../db/sql-executor";
import { toErrorMessage } from "../../common/utils/errors";
import { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";

/** 单条 INSERT 语句的行数上限，控制绑定参数数量与单语句体积。 */
const ROWS_PER_STATEMENT = 100;

/**
 * 曝光日志表的列顺序，与下面 VALUES 占位符顺序严格对应。
 *
 * <p>source 写死为 PAGE：服务端「返回了一页」只能证明候选曝光，不能证明用户看见，
 * 训练与负样本必须只认客户端可视区确认的 CLIENT 行。
 *
 * <p>policy_version 由服务端在快照构建时解析（召回空间 + 排序契约），客户端不可自报；
 * 离线归因与反事实评估按该列分组即可复现当时的候选集与排序口径。
 */
const PAGE_INSERT_PREFIX =
  "INSERT INTO feed_exposure (user_id, session_id, note_id, position, experiment, bucket, policy_version, source) VALUES ";

/** 单行占位符；source 用字面量 'PAGE'，其余 7 个值走绑定参数。 */
const PAGE_ROW_PLACEHOLDER = "(?, ?, ?, ?, ?, ?, ?, 'PAGE')";

/**
 * 客户端可视曝光批量写入：带 event_id 幂等键，重复上报由
 * ON CONFLICT (user_id, event_id) DO NOTHING 吞掉，返回受影响行数即真实新增数。
 */
const CLIENT_INSERT_PREFIX =
  "INSERT INTO feed_exposure (user_id, session_id, note_id, position, experiment, bucket, policy_version, event_id, source, dwell_ms, visible_ratio) VALUES ";

/** 单行占位符；source 用字面量 'CLIENT'，其余 10 个值走绑定参数。 */
const CLIENT_ROW_PLACEHOLDER = "(?, ?, ?, ?, ?, ?, ?, ?, 'CLIENT', ?, ?)";

/** 客户端上报的一条可视曝光。 */
export interface ClientExposureEvent {
  /** 客户端生成的事件 ID，同一 (user, eventId) 只落一行。 */
  eventId: string;
  noteId: number;
  sessionId: string;
  /** 页内下标（0 起），用于位置偏差分析。 */
  position: number;
  /** 可视区内累计停留毫秒，缺省 0。 */
  dwellMs?: number | null;
  /** 上报时刻可见面积占比 0..1，缺省 null。 */
  visibleRatio?: number | null;
}

/** 一批客户端曝光的上报结果；三类计数之和等于去重后的输入条数。 */
export interface ClientExposureResult {
  /** 真正新增的曝光行数（ON CONFLICT DO NOTHING 未吞掉的行）。 */
  accepted: number;
  /** 幂等命中：库内已有同一 (user, eventId)，或批内重复。 */
  duplicate: number;
  /** 被拒：笔记不存在、非 APPROVED+PUBLIC，或字段非法。 */
  rejected: number;
}

/**
 * 曝光写入器。为一次 Feed 页写 PAGE 候选曝光，也为客户端可视确认写 CLIENT 曝光，
 * 实验与桶位取自 {@link ExperimentAssignmentService}，离线 `ml/scripts/ab_analysis.py`
 * 可直接按 (experiment, bucket) 分组。
 */
@Injectable()
export class ExposureLoggerService {
  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    private readonly assignment: ExperimentAssignmentService,
  ) {}

  /**
   * 记录一页候选曝光（source='PAGE'），返回成功写入的行数。
   *
   * <p>这一层事实只能证明「服务端把笔记放进了返回页」，不能证明用户看见；
   * 它的用途是 A/B 分桶完整性与位置偏差的基数，训练/负样本必须改用
   * {@link logClientEvents} 的 CLIENT 行。
   *
   * <p>position 使用页内下标（0 起），与离线 CTR 偏差分析需要的展示位置一致。
   * policyVersion 由调用方从会话快照读取，服务端解析、客户端不可自报。
   * 无登录用户、空列表或数据库不可用时返回 0，调用方无需感知差异。
   */
  async logPage(
    userId: number | null,
    sessionId: string,
    noteIds: readonly number[],
    policyVersion: string,
  ): Promise<number> {
    if (userId == null || userId <= 0 || noteIds.length === 0) return 0;
    try {
      const resolution = await this.assignment.resolve("feed", userId);
      let written = 0;
      for (let start = 0; start < noteIds.length; start += ROWS_PER_STATEMENT) {
        const slice = noteIds.slice(start, start + ROWS_PER_STATEMENT);
        const placeholders: string[] = [];
        const params: unknown[] = [];
        for (let index = 0; index < slice.length; index++) {
          placeholders.push(PAGE_ROW_PLACEHOLDER);
          params.push(
            userId,
            sessionId,
            slice[index],
            start + index,
            resolution.experiment,
            resolution.bucket,
            policyVersion,
          );
        }
        const affected = await this.executor.update(
          PAGE_INSERT_PREFIX + placeholders.join(", "),
          params,
        );
        written += affected;
      }
      return written;
    } catch (err) {
      // 曝光属于旁路事实，写入失败不影响本次 Feed；保留告警供对账发现漏埋。
      console.warn("[exposure] page log failed: " + toErrorMessage(err));
      return 0;
    }
  }

  /**
   * 记录一批客户端可视区确认曝光。
   *
   * <p>与 {@link logPage} 的区别是「谁证明用户看见了」：这里的事实来自客户端
   * IntersectionObserver，只在卡片进入可视区后上报，因此可以作为训练正负样本的
   * 曝光分母；同时用 event_id 做幂等，客户端重试/离线补发不会重复计数。
   *
   * @param userId 登录用户 ID；匿名调用直接返回零计数（没有稳定身份无法归因）
   * @param events 一批上报事件，调用方需已按批大小上限截断
   * @param policyBySession 会话 → 策略号映射；由服务端从会话快照读取，缺失时落空串
   * @returns accepted/duplicate/rejected 三类计数
   */
  async logClientEvents(
    userId: number | null,
    events: readonly ClientExposureEvent[],
    policyBySession: ReadonlyMap<string, string> = new Map(),
  ): Promise<ClientExposureResult> {
    const result: ClientExposureResult = {
      accepted: 0,
      duplicate: 0,
      rejected: 0,
    };
    if (userId == null || userId <= 0 || events.length === 0) return result;

    // 第一层：字段自检 + 批内去重。批内重复直接算 duplicate，不必打到数据库。
    const uniqueBatch: ClientExposureEvent[] = [];
    const seen = new Set<string>();
    for (const event of events) {
      const eventId = event.eventId.trim();
      if (eventId.length === 0 || event.noteId <= 0) {
        result.rejected++;
        continue;
      }
      if (seen.has(eventId)) {
        result.duplicate++;
        continue;
      }
      seen.add(eventId);
      uniqueBatch.push({ ...event, eventId });
    }
    if (uniqueBatch.length === 0) return result;

    try {
      // 第二层：可见性门禁。已下架/待审/私密笔记的曝光不落库，
      // 否则这些行会以「曝光未点击」的形式进入负样本，污染内容合规边界。
      const visibleNoteIds = await this.loadVisibleNoteIds(
        uniqueBatch.map((event) => event.noteId),
      );
      const accepted = uniqueBatch.filter((event) =>
        visibleNoteIds.has(event.noteId),
      );
      result.rejected += uniqueBatch.length - accepted.length;
      if (accepted.length === 0) return result;

      const resolution = await this.assignment.resolve("feed", userId);
      let written = 0;
      for (let start = 0; start < accepted.length; start += ROWS_PER_STATEMENT) {
        const slice = accepted.slice(start, start + ROWS_PER_STATEMENT);
        const placeholders: string[] = [];
        const params: unknown[] = [];
        for (const event of slice) {
          placeholders.push(CLIENT_ROW_PLACEHOLDER);
          params.push(
            userId,
            event.sessionId,
            event.noteId,
            event.position,
            resolution.experiment,
            resolution.bucket,
            policyBySession.get(event.sessionId) ?? "",
            event.eventId,
            event.dwellMs ?? 0,
            event.visibleRatio ?? null,
          );
        }
        written += await this.executor.update(
          CLIENT_INSERT_PREFIX +
            placeholders.join(", ") +
            " ON CONFLICT (user_id, event_id) DO NOTHING",
          params,
        );
      }
      result.accepted = written;
      // 命中幂等键的行既没写入也没被拒绝，计入 duplicate。
      result.duplicate += accepted.length - written;
      return result;
    } catch (err) {
      // 与 logPage 同语义：曝光旁路失败不能反压客户端。已计入的 rejected 保留，
      // 未落库的条数不重复计数，由客户端下批重试或对账发现。
      console.warn("[exposure] client report failed: " + toErrorMessage(err));
      return result;
    }
  }

  /**
   * 查出本批 noteId 中仍然「APPROVED + PUBLIC」的集合。
   * 单条 IN 查询而非逐个查，批上限 50 时绑定参数规模可控。
   */
  private async loadVisibleNoteIds(
    noteIds: readonly number[],
  ): Promise<Set<number>> {
    const unique = Array.from(new Set(noteIds));
    const placeholders = unique.map(() => "?").join(", ");
    const rows = await this.executor.queryForList<{ id: number | string }>(
      "SELECT id FROM note WHERE id IN (" +
        placeholders +
        ") AND status = 'APPROVED' AND visibility = 'PUBLIC'",
      unique,
    );
    return new Set(rows.map((row) => Number(row.id)));
  }
}
