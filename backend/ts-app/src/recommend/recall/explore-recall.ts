/**
 * @file explore-recall.ts
 * @brief 探索召回通道：冷启动 tier1 上按 Beta 后验做 Thompson Sampling 打散。
 * @description 以 zrevrangebyscore(+inf → 72h 前) 读取最新合格成员，排除点击过多的已起量内容；每条候选以 (1+点击, 1+未点击) 的 Beta 后验采样一次作为路内分数，天然按不确定性给冷启动物料机会。同分按新鲜度、笔记 ID 决胜保证可复现；随机源可注入，便于单测锁定行为。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { parseDoubleStrict, parseLongStrict } from "../common/parsers";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/** 可注入的 [0,1) 均匀随机源；缺省用 Math.random，测试可用固定序列替代。 */
export const EXPLORE_RNG = Symbol("EXPLORE_RNG");

/** 单条候选的 Beta 后验参数。 */
export interface BetaPosterior {
  alpha: number;
  beta: number;
}

/**
 * 探索召回：从 {@code rec:cold:tier1} 读取分数被解释为创建时间毫秒的成员，
 * 只保留 72 小时内且累计点击少于 100 的候选——它们正是“还没被验证过”的内容。
 *
 * <p>排序规则从确定性加权改成 Thompson Sampling：每个候选从
 * {@code Beta(1+点击, 1+未点击)} 采样一次，点击历史冷门但样本少的候选有较高概率被抽中，
 * 从而在多次请求中自然获得曝光；样本充足且 CTR 高的候选则稳定靠前。
 * 该规则不需要额外存储，直接复用 {@code note:{id}:stats} 的曝光/点击。
 */
@Injectable()
export class ExploreRecall implements RecallChannel {
  private static readonly COLD_TIER1 = "rec:cold:tier1";
  private static readonly EXPIRE_HOURS = 72;
  private static readonly CLICK_THRESHOLD = 100;
  private static readonly MAX_SAMPLING_ROUNDS = 64;

  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Optional() @Inject(EXPLORE_RNG) private readonly rng?: () => number,
  ) {}

  channelId(): string {
    return "explore";
  }

  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      if (ctx.maxCandidates <= 0) return [];
      const now = Date.now();
      const cutoff = now - ExploreRecall.EXPIRE_HOURS * 3600 * 1000;
      const entries = await this.redis.zrevrangebyscore(
        ExploreRecall.COLD_TIER1,
        "+inf",
        cutoff,
        "WITHSCORES",
        "LIMIT",
        0,
        // 多取 2 倍候选，吸收资格过滤损耗后再截断到上限（与 Java 基线一致）。
        ctx.maxCandidates * 2,
      );
      if (entries == null || entries.length === 0) {
        return [];
      }

      const scored: ScoredCandidate[] = [];
      for (let i = 0; i + 1 < entries.length; i += 2) {
        const member = entries[i];
        const score = entries[i + 1];
        // 循环条件已保证两项存在，守卫仅为满足 noUncheckedIndexedAccess。
        if (member == null || score == null) {
          continue;
        }
        const createMs = Math.trunc(Number(score));
        if (createMs < cutoff) continue;
        const noteId = parseLongStrict(member);

        const statsKey = "note:" + noteId + ":stats";
        const clickRaw = await this.redis.hget(statsKey, "click_count");
        const clicks = parseDoubleStrict(
          clickRaw != null ? String(clickRaw) : "0",
        );
        // 点击已达标说明内容已被验证，交给热门/ItemCF 等通道，不再占用探索预算。
        if (clicks >= ExploreRecall.CLICK_THRESHOLD) continue;

        const expRaw = await this.redis.hget(statsKey, "exposure_count");
        const exposure = parseDoubleStrict(
          expRaw != null ? String(expRaw) : "0",
        );

        const posterior = ExploreRecall.posterior(clicks, exposure);
        scored.push({
          noteId,
          createMs,
          sample: ExploreRecall.sampleBeta(
            posterior.alpha,
            posterior.beta,
            this.random,
          ),
        });
      }

      scored.sort(ExploreRecall.compare);
      return scored.slice(0, ctx.maxCandidates).map((candidate) => ({
        noteId: candidate.noteId,
        channelId: this.channelId(),
        score: candidate.sample,
      }));
    } catch {
      return [];
    }
  }

  /** 统一随机源：注入缺失时回退 Math.random，保证生产默认行为不变。 */
  private get random(): () => number {
    return this.rng ?? Math.random;
  }

  /**
   * 由曝光/点击推导 Beta 后验：successes=点击，failures=曝光-点击。
   * 加 1 的均匀先验保证零样本候选仍有完整采样区间，不会被永久压死。
   */
  static posterior(clicks: number, exposure: number): BetaPosterior {
    const safeClicks = Number.isFinite(clicks) ? Math.max(0.0, clicks) : 0.0;
    const safeExposure = Number.isFinite(exposure) ? Math.max(0.0, exposure) : 0.0;
    const failures = Math.max(0.0, safeExposure - safeClicks);
    return { alpha: 1.0 + safeClicks, beta: 1.0 + failures };
  }

  /**
   * 采样 Beta(alpha, beta)：由两个 Gamma 变量归一化得到（Marsaglia-Tsang）。
   * 形状参数缺失或非正时退回后验均值，避免 NaN 进入排序。
   */
  static sampleBeta(
    alpha: number,
    beta: number,
    rng: () => number = Math.random,
  ): number {
    if (!(alpha > 0.0) || !(beta > 0.0)) {
      const total = alpha + beta;
      return total > 0.0 ? alpha / total : 0.5;
    }
    const x = ExploreRecall.sampleGamma(alpha, rng);
    const y = ExploreRecall.sampleGamma(beta, rng);
    const total = x + y;
    return total > 0.0 ? x / total : alpha / (alpha + beta);
  }

  /** Gamma(shape,1) 采样；shape<1 用 U^(1/shape) 提升技巧处理。 */
  static sampleGamma(shape: number, rng: () => number): number {
    if (shape < 1.0) {
      const boosted = ExploreRecall.sampleGamma(shape + 1.0, rng);
      const uniform = Math.max(rng(), Number.EPSILON);
      return boosted * Math.pow(uniform, 1.0 / shape);
    }
    const d = shape - 1.0 / 3.0;
    const c = 1.0 / Math.sqrt(9.0 * d);
    for (let round = 0; round < ExploreRecall.MAX_SAMPLING_ROUNDS; round++) {
      const normal = ExploreRecall.sampleNormal(rng);
      const v = 1.0 + c * normal;
      if (v <= 0.0) continue;
      const cubed = v * v * v;
      const uniform = rng();
      if (uniform < 1.0 - 0.0331 * normal ** 4) {
        return d * cubed;
      }
      if (
        Math.log(Math.max(uniform, Number.EPSILON)) <
        0.5 * normal * normal + d * (1.0 - cubed + Math.log(cubed))
      ) {
        return d * cubed;
      }
    }
    // 极端随机序列下放弃拒绝采样，直接用后验均值兜底，保证函数总有有限返回值。
    return shape;
  }

  /** 标准正态采样（Box-Muller）。 */
  static sampleNormal(rng: () => number): number {
    const u1 = Math.max(rng(), Number.EPSILON);
    const u2 = rng();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /** 采样值降序 → 创建时间降序 → noteId 升序，保证同分时结果可复现。 */
  private static compare(a: ScoredCandidate, b: ScoredCandidate): number {
    if (b.sample !== a.sample) return b.sample - a.sample;
    if (b.createMs !== a.createMs) return b.createMs - a.createMs;
    return a.noteId - b.noteId;
  }
}

/** 采样阶段的内部候选，保留创建时间用于同分决胜。 */
interface ScoredCandidate {
  noteId: number;
  createMs: number;
  sample: number;
}
