/**
 * @file admin-experiment.service.ts
 * @brief 实验分桶服务：基于稳定哈希的流量切分与变体分配。
 * @description 对 (experiment, userId) 计算稳定哈希落入 [0,100) 区间：低于 traffic 阈值进 control 门，否则按 variants 顺序取模分桶。traffic 缺失/NaN 兜底为 100%，未注册实验恒返 control——保证脏配置不产生随机行为或异常。
 */
import { Inject, Injectable } from "@nestjs/common";
import { assignVariant } from "../../recommend/experiment/experiment-bucket";
import { REDIS, RedisClient } from "../../redis/redis.provider";

const EXPERIMENT_PREFIX = "rec:ab:experiment:";

/**
 * Redis 中 A/B 实验元数据和确定性分桶的 owner（对应 Java AdminExperimentService）。
 */
@Injectable()
export class AdminExperimentService {
  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  /** 创建实验 Hash，并把 layer 记录到现有层索引集合。 */
  async createExperiment(config: Record<string, unknown>): Promise<string> {
    const expId =
      "exp_" + crypto.randomUUID().replace(/-/g, "").substring(0, 8);
    const encoded: Record<string, string> = {};
    for (const [key, value] of Object.entries(config)) {
      encoded[key] = String(value);
    }
    await this.redis.hset(EXPERIMENT_PREFIX + expId, encoded);
    await this.redis.sadd("rec:ab:layer_index", String(config.layer));
    return expId;
  }

  /** 扫描当前实验 Hash 并回填 ID。Redis KEYS 会遍历键空间，只适合现有开发规模。 */
  async listExperiments(): Promise<Record<string, string>[]> {
    const keys = await this.redis.keys(EXPERIMENT_PREFIX + "*");
    if (keys == null || keys.length === 0) {
      return [];
    }
    const experiments: Record<string, string>[] = [];
    for (const key of keys) {
      const id = key.substring(EXPERIMENT_PREFIX.length);
      const metadata = await this.redis.hgetall(key);
      metadata.id = id;
      experiments.push(metadata);
    }
    return experiments;
  }

  /** 对 user/experiment 组合做 10000 桶确定性分配；未命中实验流量时返回首个 control 变体。 */
  async assignExperiment(
    experimentName: string,
    userId: number,
  ): Promise<string> {
    const config = await this.redis.hgetall(EXPERIMENT_PREFIX + experimentName);
    // 分桶规则与推荐链路共享同一纯函数，避免管理端和在线覆盖口径漂移。
    return assignVariant(experimentName, userId, config);
  }
}
