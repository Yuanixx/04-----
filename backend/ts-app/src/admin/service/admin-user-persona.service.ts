/**
 * @file admin-user-persona.service.ts
 * @brief 管理端用户画像聚合服务：UTC 日粒度趋势/分布与在线兴趣标签合并。
 * @description 从 behavior_event 按 UTC 日聚合活跃/事件/类目分布，再合并 Redis 用户兴趣 ZSet 作为 interests 输出。SQL 中显式 AT TIME ZONE 'UTC' 保证跨时区部署口径一致；数值经 Number() 归一化 numeric 字符串。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import type { UserPersonaResponse } from "../dto/user-persona.response";

/**
 * 用户行为聚合和在线兴趣标签的只读 owner（对应 Java AdminUserPersonaService）。
 * Redis 标签读取失败仅降级 interests，PostgreSQL 聚合异常仍向上传播。
 */
@Injectable()
export class AdminUserPersonaService {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
  ) {}

  /**
   * 聚合用户画像：最近 days 天的行为趋势、类型/分类分布和 Redis 兴趣标签。
   * 参数：userId 目标用户；days 统计窗口（7..90 天，有界防止全表扫描）。
   * 返回：UserPersonaResponse；PG 聚合为主、Redis 标签为辅的混合视图。
   * 抛出：badRequest（参数越界）、notFound（用户不存在）。
   */
  async getUserPersona(
    userId: number,
    days: number,
  ): Promise<UserPersonaResponse> {
    // 先做入参校验与存在性检查：404 与"无行为数据的空画像"必须可区分。
    validateRequest(userId, days);
    await ensureUserExists(this.executor, userId);
    // 汇总行：总事件数/活跃天数/平均停留/最近活跃，一次聚合查询取回。
    const summary = await readSummary(this.executor, userId, days);
    // 搜索次数单独查 search_query 表：搜索行为不在 behavior_event 内，
    // 无法并入上面的汇总聚合，只能独立 COUNT。
    const searchCount = await this.executor.queryForObject<number>(
      `SELECT COUNT(*) FROM search_query
       WHERE user_id = ? AND timestamp >= NOW() - (? * INTERVAL '1 day')`,
      [userId, days],
    );
    return {
      windowDays: days,
      // 以下依次把原始行转换为响应字段：null/异常值统一兜底为 0 或 null，
      // 保证画像接口对脏数据免疫（只读展示接口不应因数据问题 500）。
      totalEvents: number(summary.total_events),
      activeDays: number(summary.active_days),
      searchCount: searchCount ?? 0,
      averageDwellTimeSeconds: decimal(summary.average_dwell_time_seconds),
      lastActiveAt: toInstant(summary.last_active_at),
      // 四个明细维度按序装配；await 顺序即响应字段顺序，便于对照排查。
      dailyActivity: await readDailyActivity(this.executor, userId, days),
      eventTypes: await readEventTypes(this.executor, userId, days),
      categories: await readCategories(this.executor, userId, days),
      interests: await this.readInterestTags(userId),
    };
  }

  /**
   * 读取 Redis 有序集里的在线兴趣标签 Top 8（推荐管线写入，score 为兴趣权重）。
   * 降级策略：Redis 异常只告警并返回空数组——画像的 PG 部分仍是完整可用的，
   * 不能因辅助数据源故障拖垮整个画像接口。
   */
  private async readInterestTags(
    userId: number,
  ): Promise<UserPersonaResponse["interests"]> {
    try {
      // ZREVRANGE 按分数从高到低取前 8；WITHSCORES 让成员与分数交错返回。
      const raw = await this.redis.zrevrange(
        "user:" + userId + ":tag_interests",
        0,
        7,
        "WITHSCORES",
      );
      const interests: UserPersonaResponse["interests"] = [];
      // WITHSCORES 的返回是 [tag, score, tag, score, ...]，步长 2 成对解析。
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const tag = raw[i];
        const score = Number(raw[i + 1]);
        // 分数异常（NaN）时兜底为 0：保留标签本身，不让脏分数丢掉整个条目。
        if (tag != null) {
          interests.push({ tag, score: Number.isFinite(score) ? score : 0 });
        }
      }
      return interests;
    } catch (err) {
      console.warn(
        `Unable to read interest tags for user ${userId}:`,
        toErrorMessage(err),
      );
      return [];
    }
  }
}

// 入参校验：userId 必须为正；days 限制在 7..90——下限保证"趋势"有意义，
// 上限约束 behavior_event 的扫描范围，防止超大窗口拖垮数据库。
function validateRequest(userId: number, days: number): void {
  if (userId == null || userId <= 0) {
    throw BusinessException.badRequest("user id must be positive");
  }
  if (days < 7 || days > 90) {
    throw BusinessException.badRequest("days must be between 7 and 90");
  }
}

// 存在性检查：COUNT 而非 SELECT 行，命中主键索引代价极小；
// 不存在时抛 404，与"存在但无行为数据"的空画像严格区分。
async function ensureUserExists(
  executor: SqlExecutor,
  userId: number,
): Promise<void> {
  const userCount = await executor.queryForObject<number>(
    "SELECT COUNT(*) FROM cc_user WHERE id = ?",
    [userId],
  );
  if (userCount == null || userCount === 0) {
    throw BusinessException.notFound("User not found");
  }
}

// 汇总聚合：单行返回四个核心指标。
// - total_events：窗口内行为事件总数；
// - active_days：按 UTC 日期去重的活跃天数（AT TIME ZONE 'UTC'::date 归日）；
// - average_dwell_time_seconds：仅对 dwell_time > 0 求均值（CASE WHEN 过滤
//   停留为 0/NULL 的曝光类事件），COALESCE 兜底无有效样本时返回 0；
// - last_active_at：最近一次行为时间，无行为时为 NULL。
async function readSummary(
  executor: SqlExecutor,
  userId: number,
  days: number,
): Promise<Record<string, unknown>> {
  const summary = await executor.queryForMap(
    `SELECT COUNT(*) AS total_events,
       COUNT(DISTINCT (timestamp AT TIME ZONE 'UTC')::date) AS active_days,
       COALESCE(AVG(CASE WHEN dwell_time > 0 THEN dwell_time END), 0) AS average_dwell_time_seconds,
       MAX(timestamp) AS last_active_at
FROM behavior_event
WHERE user_id = ? AND timestamp >= NOW() - (? * INTERVAL '1 day')`,
    [userId, days],
  );
  // queryForMap 理论上聚合必有单行，兜底空对象让下游 number()/decimal() 归 0。
  return summary ?? {};
}

// 每日活跃趋势：按 UTC 日期 GROUP BY 统计事件数，日期升序返回，
// 前端可直接按序绘制折线图，无需再排序。
async function readDailyActivity(
  executor: SqlExecutor,
  userId: number,
  days: number,
): Promise<UserPersonaResponse["dailyActivity"]> {
  const rows = await executor.queryForList<Record<string, unknown>>(
    `SELECT (timestamp AT TIME ZONE 'UTC')::date AS activity_date, COUNT(*) AS event_count
     FROM behavior_event
     WHERE user_id = ? AND timestamp >= NOW() - (? * INTERVAL '1 day')
     GROUP BY (timestamp AT TIME ZONE 'UTC')::date
     ORDER BY activity_date`,
    [userId, days],
  );
  // 行映射：Date/字符串统一转 YYYY-MM-DD 文本，计数兜底 0。
  return rows.map((row) => ({
    date: toLocalDate(row.activity_date),
    count: number(row.event_count),
  }));
}

// 行为类型分布：按 event_type 聚合，取次数最多的前 8 类；
// event_count DESC, event_type 双键排序保证同计数时次序稳定（分页/对比可复现）。
async function readEventTypes(
  executor: SqlExecutor,
  userId: number,
  days: number,
): Promise<UserPersonaResponse["eventTypes"]> {
  const rows = await executor.queryForList<Record<string, unknown>>(
    `SELECT event_type AS label, COUNT(*) AS event_count
     FROM behavior_event
     WHERE user_id = ? AND timestamp >= NOW() - (? * INTERVAL '1 day')
     GROUP BY event_type
     ORDER BY event_count DESC, event_type
     LIMIT 8`,
    [userId, days],
  );
  return rows.map((row) => ({
    label: String(row.label),
    count: number(row.event_count),
  }));
}

// 内容类目分布：LEFT JOIN category——事件可能没有类目（category_id 为空或失效），
// 用 LEFT 而非 INNER 才不会丢行；COALESCE 把缺失类目归入"未分类"占位，
// 保证分布总和与事件总数可对上。取前 6 类，排序稳定性处理同 eventTypes。
async function readCategories(
  executor: SqlExecutor,
  userId: number,
  days: number,
): Promise<UserPersonaResponse["categories"]> {
  const rows = await executor.queryForList<Record<string, unknown>>(
    `SELECT COALESCE(c.name, '未分类') AS label, COUNT(*) AS event_count
     FROM behavior_event b
     LEFT JOIN category c ON c.id = b.category_id
     WHERE b.user_id = ? AND b.timestamp >= NOW() - (? * INTERVAL '1 day')
     GROUP BY COALESCE(c.name, '未分类')
     ORDER BY event_count DESC, label
     LIMIT 6`,
    [userId, days],
  );
  return rows.map((row) => ({
    label: String(row.label),
    count: number(row.event_count),
  }));
}

// 数值兜底转换：null 归 0；number 直接用；字符串（驱动返回 numeric 文本）安全解析，
// 非有限数归 0——画像展示层不接受 NaN/Infinity。
function number(value: unknown): number {
  if (value == null) {
    return 0;
  }
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** BigDecimal 等价：优先保留精确数值；JSON 层输出为 number（与 Jackson 序列化 BigDecimal 一致）。 */
function decimal(value: unknown): number {
  if (value == null) {
    return 0;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

// 时间戳兜底转换：Date 原样返回；字符串尝试解析，非法时间返回 null
// （响应字段可空），绝不让脏时间戳抛错。
function toInstant(value: unknown): Date | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Date) {
    return value;
  }
  try {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

// 日期文本归一化为 YYYY-MM-DD：Date 走 ISO 截取；字符串优先直接匹配前缀
// （避免时区偏移改变日期）；解析失败原样返回，交由前端容错。
function toLocalDate(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    return text.slice(0, 10);
  }
  try {
    return new Date(text).toISOString().slice(0, 10);
  } catch {
    return text;
  }
}
