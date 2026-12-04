/**
 * @file experiment-assignment.service.ts
 * @brief 实验解析：确定当前生效实验、用户桶位与变体级参数覆盖。
 * @description 读取 `rec:ab:active` 中登记的生效实验名，用共享纯函数算桶，再从实验 Hash 的
 * `override:{bucket}:{key}` 字段收集数值覆盖。实验缺失、哈希异常或覆盖值非法时一律退化为
 * "无实验 + 空覆盖"，保证分桶能力不会把在线排序变成随机或不可用。
 */
import { Inject, Injectable } from "@nestjs/common";
import { REDIS, type RedisClient } from "../../redis/redis.provider";
import { assignVariant, type ExperimentConfig } from "./experiment-bucket";

/** 登记"当前生效实验名"的 Hash：field 为实验作用的 section（如 feed / ranking）。 */
const ACTIVE_KEY = "rec:ab:active";

/** 实验元数据 Hash 前缀，与管理端 AdminExperimentService 约定一致。 */
const EXPERIMENT_PREFIX = "rec:ab:experiment:";

/** 变体参数覆盖的字段前缀：`override:{bucket}:{key}` → 数值字符串。 */
const OVERRIDE_PREFIX = "override:";

/** 一次解析结果：实验名、用户桶位与按 key 索引的数值覆盖。 */
export interface ExperimentResolution {
  experiment: string;
  bucket: string;
  overrides: Map<string, number>;
}

/** 未进入任何实验时的安全结果：无实验、control 桶、无覆盖。 */
const NO_EXPERIMENT: ExperimentResolution = {
  experiment: "",
  bucket: "control",
  overrides: new Map<string, number>(),
};

/**
 * 实验分桶与覆盖读取器。管理端写实验 Hash，本服务只读；
 * 所有方法在 Redis 故障时返回安全默认值，不向推荐主链路抛错。
 */
@Injectable()
export class ExperimentAssignmentService {
  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  /** 读取指定作用域当前生效的实验名；未配置或读取失败返回 null。 */
  async activeExperimentName(scope: string): Promise<string | null> {
    try {
      const name = await this.redis.hget(ACTIVE_KEY, scope);
      if (name == null) return null;
      const trimmed = String(name).trim();
      return trimmed === "" ? null : trimmed;
    } catch {
      return null;
    }
  }

  /**
   * 解析某个用户的实验、桶位与覆盖。
   *
   * <p>匿名用户没有稳定身份，无法保证同一实验内的一致体验，直接返回无实验结果；
   * 该结果同时用于曝光落库，因此曝光行的 experiment 字段为空、bucket 固定 control。
   */
  async resolve(
    scope: string,
    userId: number | null,
  ): Promise<ExperimentResolution> {
    if (userId == null || userId <= 0) return NO_EXPERIMENT;
    const experiment = await this.activeExperimentName(scope);
    if (experiment == null) return NO_EXPERIMENT;

    let config: ExperimentConfig | null = null;
    try {
      config = await this.redis.hgetall(EXPERIMENT_PREFIX + experiment);
    } catch {
      return NO_EXPERIMENT;
    }
    if (config == null || Object.keys(config).length === 0) {
      return NO_EXPERIMENT;
    }
    const bucket = assignVariant(experiment, userId, config);
    return {
      experiment,
      bucket,
      overrides: parseOverrides(config, bucket),
    };
  }

  /**
   * 读取单个数值覆盖：命中该用户桶位时返回覆盖值，否则返回 null。
   * 覆盖值只接受有限数，负值按 0 处理，避免实验配置把权重写成负数破坏几何平均。
   */
  async getOverride(
    scope: string,
    userId: number | null,
    key: string,
  ): Promise<number | null> {
    const resolution = await this.resolve(scope, userId);
    const value = resolution.overrides.get(key);
    return value == null ? null : Math.max(0, value);
  }
}

/** 收集 `override:{bucket}:` 前缀的数值字段；非法值静默跳过，不影响其余覆盖。 */
function parseOverrides(
  config: ExperimentConfig,
  bucket: string,
): Map<string, number> {
  const prefix = OVERRIDE_PREFIX + bucket + ":";
  const overrides = new Map<string, number>();
  for (const [field, raw] of Object.entries(config)) {
    if (!field.startsWith(prefix)) continue;
    const key = field.substring(prefix.length);
    if (key === "") continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      overrides.set(key, parsed);
    }
  }
  return overrides;
}
