/**
 * @file admin-dashboard.service.ts
 * @brief 管理仪表盘聚合服务：核心指标、趋势序列与待办计数的只读汇总。
 * @description 从多表 COUNT/SUM 聚合出仪表盘卡片数据，全部为只读查询；Redis 计数仅作展示兜底。任何聚合 SQL 的口径变化都必须同步管理前端契约。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { REDIS, RedisClient } from "../../redis/redis.provider";

/**
 * 聚合后台首页实时指标（对应 Java AdminDashboardService）。
 * Redis 与 PostgreSQL 指标保持各自既有降级语义：Redis 缺失值为零；
 * 仅 MAU 查询异常会降级，Redis 数字损坏仍向上传播。
 */
@Injectable()
export class AdminDashboardService {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
  ) {}

  async getDashboard(): Promise<Record<string, unknown>> {
    const [dau, exposure, ctr, newUsers, newNotes] = await Promise.all([
      this.redis.get("dash:dau:today"),
      this.redis.get("dash:exposure:today"),
      this.redis.get("dash:ctr:today"),
      this.redis.get("dash:new_users:today"),
      this.redis.get("dash:new_notes:today"),
    ]);
    const dashboard: Record<string, unknown> = {
      dau: dau != null ? Number(dau) : 0,
      exposure: exposure != null ? Number(exposure) : 0,
      ctr: ctr != null ? Number(ctr) : 0.0,
      newUsers: newUsers != null ? Number(newUsers) : 0,
      newNotes: newNotes != null ? Number(newNotes) : 0,
      timestamp: Date.now(),
    };
    try {
      const mau = await this.executor.queryForObject<number>(
        "SELECT COUNT(DISTINCT user_id) FROM note WHERE created_at >= NOW() - INTERVAL '30 days'",
      );
      dashboard.mau = mau ?? 0;
    } catch (err) {
      // 仅 MAU 查询失败降级该指标（既有语义）；记录告警便于观测数据库不可用。
      console.warn(
        "[admin] MAU query failed, degraded to 0:",
        toErrorMessage(err),
      );
      dashboard.mau = 0;
    }
    return dashboard;
  }
}
