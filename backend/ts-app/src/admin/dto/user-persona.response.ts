/**
 * @file user-persona.response.ts
 * @brief 管理端用户画像响应 DTO（趋势/分布/兴趣标签聚合）。
 * @description 承载画像页的聚合结果：总事件数、活跃天数、平均停留、日活序列、事件类型分布、类目分布与 Redis 在线兴趣标签合并结果。口径为 UTC 日粒度聚合，与在线推荐读取的兴趣键保持同源。
 */
/**
 * 管理端可视化画像：指定 UTC 时间窗内的行为聚合与在线兴趣快照，
 * 不暴露原始事件明细。PostgreSQL 聚合与 Redis 兴趣读取不在同一事务中。
 */
export interface UserPersonaResponse {
  windowDays: number;
  totalEvents: number;
  activeDays: number;
  searchCount: number;
  averageDwellTimeSeconds: number;
  lastActiveAt: Date | null;
  dailyActivity: DailyActivity[];
  eventTypes: Breakdown[];
  categories: Breakdown[];
  interests: InterestTag[];
}

/** 单个 UTC 日期的行为事件计数。 */
export interface DailyActivity {
  date: string;
  count: number;
}

/** 事件类型或内容分类的标签及聚合计数。 */
export interface Breakdown {
  label: string;
  count: number;
}

/** 在线兴趣标签及其当前 Redis 排序分。 */
export interface InterestTag {
  tag: string;
  score: number;
}
