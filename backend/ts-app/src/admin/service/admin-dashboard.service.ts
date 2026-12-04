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
    // 埋点指标来自 feed_exposure + behavior_event 的真实事实，独立降级，不影响上面的卡片。
    Object.assign(dashboard, await this.loadExposureMetrics());
    return dashboard;
  }

  /**
   * 近 24 小时曝光漏斗与实验分组。
   *
   * <p>口径：曝光取 `feed_exposure` 行数，点击取 `behavior_event` 中 event_type='click' 的行数；
   * CTR 在曝光为 0 时返回 0 而不是 null，避免前端出现 NaN。实验分组只返回命中实验的曝光，
   * 供运营确认各桶曝光量是否均衡（更严格的 SRM 检验由 ml/scripts/ab_analysis.py 负责）。
   */
  private async loadExposureMetrics(): Promise<Record<string, unknown>> {
    const metrics: Record<string, unknown> = {
      exposure24h: 0,
      click24h: 0,
      ctr24h: 0.0,
      exposedUsers24h: 0,
      experiments: [] as Record<string, unknown>[],
      highRiskPending: 0,
    };
    try {
      const exposures = await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM feed_exposure WHERE exposed_at >= NOW() - INTERVAL '24 hours'",
      );
      const exposedUsers = await this.executor.queryForObject<number>(
        "SELECT COUNT(DISTINCT user_id) FROM feed_exposure WHERE exposed_at >= NOW() - INTERVAL '24 hours'",
      );
      const clicks = await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM behavior_event WHERE event_type = 'click' AND timestamp >= NOW() - INTERVAL '24 hours'",
      );
      const exposureCount = Number(exposures ?? 0);
      const clickCount = Number(clicks ?? 0);
      metrics.exposure24h = exposureCount;
      metrics.click24h = clickCount;
      metrics.exposedUsers24h = Number(exposedUsers ?? 0);
      metrics.ctr24h =
        exposureCount > 0 ? Number((clickCount / exposureCount).toFixed(4)) : 0.0;
      metrics.experiments = (
        await this.executor.queryForList<Record<string, unknown>>(
          `SELECT experiment, bucket, COUNT(*) AS exposures
             FROM feed_exposure
            WHERE exposed_at >= NOW() - INTERVAL '24 hours'
              AND experiment <> ''
            GROUP BY experiment, bucket
            ORDER BY exposures DESC
            LIMIT 10`,
        )
      ).map((row) => ({
        experiment: row.experiment,
        bucket: row.bucket,
        exposures: Number(row.exposures ?? 0),
      }));
      metrics.highRiskPending = Number(
        (await this.executor.queryForObject<number>(
          "SELECT COUNT(*) FROM audit_task WHERE risk_score >= 0.8 AND status = 'PENDING'",
        )) ?? 0,
      );
    } catch (err) {
      // 埋点是新接入的观测面：整组降级为零值并告警，不破坏既有仪表盘可用性。
      console.warn(
        "[admin] exposure metrics degraded:",
        toErrorMessage(err),
      );
    }
    return metrics;
  }
}
