/**
 * @file ranking.service.ts
 * @brief 排序服务：粗排+精排分数的加权几何平均融合与多层降级。
 * @description 降级链：ML serving 不可达→确定性启发式；批量响应破损（分数数<候选数）→整批回退不丢候选；运行时权重 NaN/负值→回退默认权重。不变量：任何异常组合下每条候选都得到有限且为正的 finalScore，顺序确定不随机。
 */
import { Inject, Injectable } from "@nestjs/common";
import { mapWithConcurrency } from "../../common/utils/concurrency";
import { APP_CONFIG, type AppConfig } from "../../config/app-config";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";
import { FeatureExtractor } from "../feature/feature-extractor";
import type { CandidateResult } from "../recall/recall-orchestrator";

/** 精排输出快照：笔记 ID、融合后的最终分、各目标概率，以及该候选是否来自关注作者。 */
export interface RankedNote {
  noteId: number | null;
  finalScore: number;
  scores: Record<string, number>;
  /** 召回阶段打上的「关注作者」标记；重排用它做关注加权（X 的 in-network 语义）。 */
  inNetwork?: boolean;
}

/** 六目标融合权重键集合（与 TARGETS 一一对应）。 */
interface FusionWeights {
  ctr: number;
  like: number;
  collect: number;
  dwell: number;
  comment: number;
  share: number;
}

/** 负反馈目标；这些头由 serving 可选输出，缺失时按 0 处理，不伪造预测。 */
type NegativeTarget =
  | "notInterested"
  | "report"
  | "muteAuthor"
  | "blockAuthor"
  | "notDwelled";

type NegativeFusionWeights = Record<NegativeTarget, number>;

type FusionMode = "geometric" | "linear";

/**
 * 两阶段在线排序服务。粗排端点输出单分数并截取最多 500 个候选，精排端点输出六个目标概率；
 * 本类只校验 HTTP 响应契约，不验证服务端实际加载的模型类型或训练状态。融合权重从运行时配置读取。
 * 任一阶段的响应缺失、长度不符或概率非法时，该阶段整批使用确定性启发式兜底。
 *
 * 融合支持两种模式：
 * - `geometric`（历史默认）：六目标概率的加权几何平均，等价于「所有目标都不能太差」；
 * - `linear`：X 的 `Final Score = Σ(weight_i × P(action_i))`，正负权重相加后做负分偏移。
 *
 * 与 Java 的差异：Java 用同步 RestTemplate；TS 用全局 fetch + AbortSignal.timeout(3000)，
 * 并显式把 Float32Array 转成普通数组再序列化（JSON.stringify(Float32Array) 会产生对象）。
 */
@Injectable()
export class RankingService {
  private static readonly TARGETS = [
    "ctr",
    "like",
    "collect",
    "dwell",
    "comment",
    "share",
  ] as const;
  private static readonly NEGATIVE_TARGETS: readonly NegativeTarget[] = [
    "notInterested",
    "report",
    "muteAuthor",
    "blockAuthor",
    "notDwelled",
  ];
  private static readonly DEFAULT_WEIGHTS: Readonly<FusionWeights> = {
    ctr: 0.2,
    like: 0.2,
    collect: 0.3,
    dwell: 0.1,
    comment: 0.15,
    share: 0.05,
  };
  /**
   * 线性加权的默认权重，取自 X 公开推荐算法（xai-org/x-algorithm）的
   * `home-mixer/params/param.rs`：click=0.274、favorite=0.708、retweet=1.0、
   * reply=5.0、share=2.118、dwell=0.05。本项目把 reply 映射到 comment、
   * retweet 映射到 collect；权重缩放的是「预测概率」而不是原始互动计数。
   */
  private static readonly DEFAULT_LINEAR_WEIGHTS: Readonly<FusionWeights> = {
    ctr: 0.274,
    like: 0.708,
    collect: 1.0,
    dwell: 0.05,
    comment: 5.0,
    share: 2.118,
  };
  /**
   * 负反馈默认权重同样来自 X 的 param.rs（not_interested=-55.72、report=-234、
   * mute_author=-58.8、block_author=-31.2、not_dwelled=-0.02）。这些权重看起来
   * 巨大，是因为对应的基础概率比点赞低几个数量级；它们乘的同样是预测概率。
   */
  private static readonly DEFAULT_NEGATIVE_WEIGHTS: Readonly<NegativeFusionWeights> =
    {
      notInterested: -55.72,
      report: -234.0,
      muteAuthor: -58.8,
      blockAuthor: -31.2,
      notDwelled: -0.02,
    };
  /**
   * X 的 `NEGATIVE_SCORES_OFFSET`：负分先线性映射到 (0, 0.001)，正分整体加
   * 0.001。这样最终分恒为正、可直接比较，同时负分永远排在正分之后。
   */
  private static readonly NEGATIVE_SCORES_OFFSET = 0.001;
  private static readonly DEFAULT_FUSION_MODE: FusionMode = "geometric";
  private static readonly COARSE_TOP_N = 500;
  private static readonly COARSE_URL = "/v1/predict/coarse";
  private static readonly FINE_URL = "/v1/predict/fine";
  private static readonly MODEL_TIMEOUT_MS = 3000;
  /** 精排兜底按候选逐条读 Redis 统计；限流并发避免最多 500 条同时打 Redis。 */
  private static readonly FALLBACK_CONCURRENCY = 20;

  constructor(
    private readonly featureExtractor: FeatureExtractor,
    private readonly runtimeConfig: RecommendationConfigService,
    private readonly experimentAssignment: ExperimentAssignmentService,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
  ) {}

  /**
   * 把 serving 相对路径拼成绝对地址。
   *
   * <p>Node 的 fetch 不接受相对 URL（浏览器才按页面 base 解析），此前直接传相对路径会让
   * 每次模型调用都以 "Failed to parse URL" 落到兜底分支——模型服务永远不会被真正调用。
   * 这里统一用 appConfig 的基地址拼接，超时与降级逻辑不变。
   */
  private modelUrl(path: string): string {
    return this.appConfig.ml.servingUrl + path;
  }

  /**
   * 排序主入口：先为全部召回候选构造 50 维特征，按粗排分截取最多 500 条；再构造 500 维精排特征，
   * 预测六目标概率并按归一化权重做几何融合。模型请求异常、响应维度或概率非法时整批使用
   * 确定性启发式回退；最终按融合分降序，候选不足 500 条全部进入精排。
   */
  async rank(
    userId: number | null,
    candidates: CandidateResult[],
  ): Promise<RankedNote[]> {
    if (candidates.length === 0) return [];

    const coarseFeatures = await this.featureExtractor.extractCoarseFeatures(
      userId,
      candidates,
    );
    const coarseScores = await this.callCoarseModelWithFallback(
      userId,
      candidates,
      coarseFeatures,
    );

    const scored: Array<[CandidateResult, number]> = [];
    for (let i = 0; i < candidates.length && i < coarseScores.length; i++) {
      const candidate = candidates[i];
      const score = coarseScores[i];
      // 循环条件已保证两数组都有第 i 项，守卫仅为满足 noUncheckedIndexedAccess。
      if (candidate == null || score == null) {
        continue;
      }
      scored.push([candidate, score]);
    }
    scored.sort((a, b) => b[1] - a[1]);
    const topCandidates = scored
      .slice(0, RankingService.COARSE_TOP_N)
      .map(([c]) => c);

    const fineFeatures = await this.featureExtractor.extractFineFeatures(
      userId,
      topCandidates,
    );
    const multiScores = await this.callFineModelWithFallback(
      userId,
      topCandidates,
      fineFeatures,
    );

    const mode = await this.loadFusionMode();
    const weights = await this.loadFusionWeights(userId, mode);
    const negativeWeights =
      mode === "linear"
        ? await this.loadNegativeFusionWeights(userId)
        : RankingService.DEFAULT_NEGATIVE_WEIGHTS;
    const positiveSum = RankingService.TARGETS.reduce(
      (sum, target) => sum + Math.max(0, weights[target]),
      0,
    );
    const negativeSum = RankingService.NEGATIVE_TARGETS.reduce(
      (sum, target) => sum + Math.max(0, -negativeWeights[target]),
      0,
    );
    const results: RankedNote[] = [];
    for (let i = 0; i < topCandidates.length && i < multiScores.length; i++) {
      const scores = multiScores[i];
      const candidate = topCandidates[i];
      // 循环条件已保证两数组都有第 i 项，守卫仅为满足 noUncheckedIndexedAccess。
      if (scores == null || candidate == null) {
        continue;
      }
      const finalScore = this.fuseScores(
        scores,
        weights,
        negativeWeights,
        mode,
        positiveSum,
        negativeSum,
      );
      results.push({
        noteId: candidate.noteId,
        finalScore,
        scores,
        inNetwork: candidate.inNetwork === true,
      });
    }
    results.sort((a, b) => b.finalScore - a.finalScore);
    return results;
  }

  /**
   * 按融合模式计算最终分。
   *
   * `geometric` 对归一化权重做加权几何平均；`linear` 复刻 X 的加权求和与负分偏移：
   * 正负概率贡献直接相加，负分经 `(combined + negativeSum) / totalSum × 0.001` 映射到
   * (0, 0.001)，正分整体加 0.001。最后除以正权重总和，把线性分压回与几何分相近的
   * 0~1 量纲，避免重排阶段 0.7×score+0.3×freshness 的实际权重被无意改变（除法是单调的）。
   */
  private fuseScores(
    scores: Record<string, number>,
    weights: Readonly<FusionWeights>,
    negativeWeights: Readonly<NegativeFusionWeights>,
    mode: FusionMode,
    positiveSum: number,
    negativeSum: number,
  ): number {
    if (mode === "linear") {
      let combined = 0.0;
      for (const target of RankingService.TARGETS) {
        const w = weights[target] ?? RankingService.DEFAULT_LINEAR_WEIGHTS[target];
        const p = this.clamp(scores[target] ?? 0.0, 0.0, 1.0);
        combined += w * p;
      }
      for (const target of RankingService.NEGATIVE_TARGETS) {
        const w =
          negativeWeights[target] ??
          RankingService.DEFAULT_NEGATIVE_WEIGHTS[target];
        const p = this.clamp(scores[target] ?? 0.0, 0.0, 1.0);
        combined += w * p;
      }
      return (
        this.offsetScore(combined, positiveSum, negativeSum) /
        (positiveSum > 0 ? positiveSum : 1.0)
      );
    }

    let product = 1.0;
    for (const target of RankingService.TARGETS) {
      const w = weights[target] ?? RankingService.DEFAULT_WEIGHTS[target];
      const s = this.clamp(scores[target] ?? 0.01, 0.001, 0.99);
      product *= Math.pow(s, w);
    }
    return product;
  }

  /**
   * X `offset_score` 的移植：把可能为负的加权和映射到严格为正的分值。
   *
   * 总权重为 0 时退化为 `max(combined, 0)`；负分在 (0, 0.001) 内按比例展开，
   * 正分加 0.001。映射单调，不改变任何两个候选的相对次序。
   */
  private offsetScore(
    combined: number,
    positiveSum: number,
    negativeSum: number,
  ): number {
    const total = positiveSum + negativeSum;
    if (total <= 0) return Math.max(combined, 0.0);
    if (combined < 0.0) {
      return ((combined + negativeSum) / total) *
        RankingService.NEGATIVE_SCORES_OFFSET;
    }
    return combined + RankingService.NEGATIVE_SCORES_OFFSET;
  }

  /** 读取融合模式；非法值或读取失败一律回退历史默认，避免配置拼写错误改变线上融合语义。 */
  private async loadFusionMode(): Promise<FusionMode> {
    try {
      const raw = await this.runtimeConfig.getString(
        "ranking",
        "fusionMode",
        RankingService.DEFAULT_FUSION_MODE,
      );
      const normalized = raw.trim().toLowerCase();
      if (normalized === "linear" || normalized === "geometric") {
        return normalized;
      }
    } catch {
      // 配置读取异常走默认模式。
    }
    return RankingService.DEFAULT_FUSION_MODE;
  }

  /**
   * 读取六目标融合权重：实验变体覆盖优先，其次运行时配置，最后模式默认权重。
   *
   * <p>覆盖键为 `{target}Weight`（如 `ctrWeight`），由实验 Hash 的
   * `override:{bucket}:{target}Weight` 提供；非有限值或负值回退默认权重，
   * 因此脏实验配置不会让融合变成 NaN。几何模式会把权重归一化到总和 1；
   * 线性模式保留原始量纲（X 的权重本身就是概率乘数，归一化会抹掉相对价值）。
   */
  private async loadFusionWeights(
    userId: number | null,
    mode: FusionMode,
  ): Promise<Readonly<FusionWeights>> {
    const defaults =
      mode === "linear"
        ? RankingService.DEFAULT_LINEAR_WEIGHTS
        : RankingService.DEFAULT_WEIGHTS;
    const weights: FusionWeights = {
      ctr: 0,
      like: 0,
      collect: 0,
      dwell: 0,
      comment: 0,
      share: 0,
    };
    let total = 0.0;
    for (const target of RankingService.TARGETS) {
      const override = await this.experimentAssignment.getOverride(
        "feed",
        userId,
        target + "Weight",
      );
      let value =
        override ??
        (await this.runtimeConfig.getDouble(
          "ranking",
          target + "Weight",
          defaults[target],
        ));
      if (!Number.isFinite(value) || value < 0) {
        value = defaults[target];
      }
      weights[target] = value;
      total += value;
    }
    if (mode === "linear") {
      return total > 0 ? weights : defaults;
    }
    if (total <= 0) {
      return defaults;
    }
    for (const target of RankingService.TARGETS) {
      weights[target] = weights[target] / total;
    }
    return weights;
  }

  /**
   * 读取负反馈权重（仅线性模式）。键名与正目标一致：`notInterestedWeight` 等；
   * 非有限值或正值（负反馈权重必须 ≤ 0）回退默认，避免一个符号写错把负反馈变成奖励。
   */
  private async loadNegativeFusionWeights(
    userId: number | null,
  ): Promise<Readonly<NegativeFusionWeights>> {
    const weights: NegativeFusionWeights = {
      notInterested: 0,
      report: 0,
      muteAuthor: 0,
      blockAuthor: 0,
      notDwelled: 0,
    };
    for (const target of RankingService.NEGATIVE_TARGETS) {
      const override = await this.experimentAssignment.getOverride(
        "feed",
        userId,
        target + "Weight",
      );
      let value =
        override ??
        (await this.runtimeConfig.getDouble(
          "ranking",
          target + "Weight",
          RankingService.DEFAULT_NEGATIVE_WEIGHTS[target],
        ));
      if (!Number.isFinite(value) || value > 0) {
        value = RankingService.DEFAULT_NEGATIVE_WEIGHTS[target];
      }
      weights[target] = value;
    }
    return weights;
  }

  private async callCoarseModelWithFallback(
    userId: number | null,
    candidates: CandidateResult[],
    features: Float32Array[],
  ): Promise<number[]> {
    try {
      const body = (await this.postJson(this.modelUrl(RankingService.COARSE_URL), {
        features: features.map((f) => Array.from(f)),
      })) as Record<string, unknown> | null;
      if (
        body != null &&
        Array.isArray(body.scores) &&
        body.scores.length === candidates.length
      ) {
        const scores = this.parseProbabilityList(body.scores);
        if (scores != null) return scores;
      }
    } catch {
      // 超时、不可用或响应非法均走兜底。
    }
    const fallback: number[] = [];
    for (const c of candidates) {
      fallback.push(await this.deterministicCoarseFallback(userId, c));
    }
    return fallback;
  }

  private async callFineModelWithFallback(
    userId: number | null,
    candidates: CandidateResult[],
    features: Float32Array[],
  ): Promise<Record<string, number>[]> {
    try {
      const body = (await this.postJson(this.modelUrl(RankingService.FINE_URL), {
        features: features.map((f) => Array.from(f)),
      })) as Record<string, unknown> | null;
      if (body != null) {
        const parsedTargets = new Map<string, number[]>();
        let valid = true;
        for (const target of RankingService.TARGETS) {
          const raw = body[target];
          if (!Array.isArray(raw) || raw.length !== candidates.length) {
            valid = false;
            break;
          }
          const parsed = this.parseProbabilityList(raw);
          if (parsed == null) {
            valid = false;
            break;
          }
          parsedTargets.set(target, parsed);
        }
        if (valid) {
          // 负反馈头是可选的：serving 尚未输出时按 0 处理，不把「没有预测」当成「预测为安全」。
          const negativeTargets = new Map<string, number[]>();
          for (const target of RankingService.NEGATIVE_TARGETS) {
            const raw = body[target];
            if (raw === undefined) continue;
            if (!Array.isArray(raw) || raw.length !== candidates.length) {
              continue;
            }
            const parsed = this.parseProbabilityList(raw);
            if (parsed != null) {
              negativeTargets.set(target, parsed);
            }
          }
          const results: Record<string, number>[] = [];
          for (let i = 0; i < candidates.length; i++) {
            const scores: Record<string, number> = {};
            for (const target of RankingService.TARGETS) {
              // valid=true 已保证每个 target 都存在且长度一致；此处用安全读取兜底 0。
              scores[target] = parsedTargets.get(target)?.[i] ?? 0;
            }
            for (const [target, values] of negativeTargets) {
              scores[target] = values[i] ?? 0;
            }
            results.push(scores);
          }
          return results;
        }
      }
    } catch {
      // 超时、不可用或响应非法均走兜底。
    }
    return mapWithConcurrency(
      candidates,
      RankingService.FALLBACK_CONCURRENCY,
      (c) => this.deterministicFineFallback(userId, c),
    );
  }

  /** POST JSON 并返回解析后的响应体；网络失败、超时、非 2xx 或非 JSON 体一律抛出由调用方兜底。 */
  private async postJson(url: string, payload: unknown): Promise<unknown> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(RankingService.MODEL_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(
        `Model server returned HTTP ${response.status} for ${url}`,
      );
    }
    return response.json();
  }

  /** 仅接受长度已由调用方校验且所有元素均为 [0,1] 有限数的概率向量。 */
  private parseProbabilityList(values: unknown[]): number[] | null {
    const parsed: number[] = [];
    for (const value of values) {
      if (typeof value !== "number") return null;
      const probability = value;
      if (
        !Number.isFinite(probability) ||
        probability < 0.0 ||
        probability > 1.0
      )
        return null;
      parsed.push(probability);
    }
    return parsed;
  }

  /** 基于召回分与行为统计构造六目标确定性兜底概率；这些分数不是训练模型输出。 */
  private async deterministicFineFallback(
    userId: number | null,
    candidate: CandidateResult,
  ): Promise<Record<string, number>> {
    const stats = await this.featureExtractor.readNoteStats(candidate.noteId);
    const exposure = stats.exposure_count ?? 0.0;
    const click = stats.click_count ?? 0.0;
    const like = stats.like_count ?? 0.0;
    const collect = stats.collect_count ?? 0.0;
    const comment = stats.comment_count ?? 0.0;
    const share = stats.share_count ?? 0.0;
    const popularity = this.logScale(
      click + like * 2 + collect * 3 + comment * 3 + share * 4 + exposure * 0.1,
    );
    const stableUserId = userId == null ? 0 : userId;
    const affinity =
      this.stableBucket(stableUserId * 31 + (candidate.noteId ?? 0), 1000) *
      0.05;

    const scores: Record<string, number> = {};
    scores.ctr = this.clamp(
      0.01 +
        (candidate.score ?? 0) * 0.2 +
        this.bayesSmooth(click, exposure, 0.08) * 0.6 +
        affinity,
      0.001,
      0.99,
    );
    scores.like = this.clamp(
      0.005 +
        this.bayesSmooth(like, Math.max(click, 1), 0.03) * 0.45 +
        popularity * 0.05,
      0.001,
      0.99,
    );
    scores.collect = this.clamp(
      0.003 +
        this.bayesSmooth(collect, Math.max(click, 1), 0.01) * 0.4 +
        popularity * 0.03,
      0.001,
      0.99,
    );
    scores.dwell = this.clamp(
      0.02 + popularity * 0.2 + (candidate.score ?? 0) * 0.2,
      0.001,
      0.99,
    );
    scores.comment = this.clamp(
      0.002 +
        this.bayesSmooth(comment, Math.max(click, 1), 0.005) * 0.35 +
        popularity * 0.02,
      0.001,
      0.99,
    );
    scores.share = this.clamp(
      0.002 +
        this.bayesSmooth(share, Math.max(click, 1), 0.002) * 0.3 +
        popularity * 0.015,
      0.001,
      0.99,
    );
    return scores;
  }

  private async deterministicCoarseFallback(
    userId: number | null,
    candidate: CandidateResult,
  ): Promise<number> {
    const stats = await this.featureExtractor.readNoteStats(candidate.noteId);
    const exposure = stats.exposure_count ?? 0.0;
    const click = stats.click_count ?? 0.0;
    const like = stats.like_count ?? 0.0;
    const collect = stats.collect_count ?? 0.0;
    const popularity = this.logScale(
      click + like * 2 + collect * 3 + exposure * 0.1,
    );
    const stableUserId = userId == null ? 0 : userId;
    const affinity =
      this.stableBucket(stableUserId * 31 + (candidate.noteId ?? 0), 1000) *
      0.03;
    return (candidate.score ?? 0) * 0.55 + popularity * 0.35 + affinity;
  }

  private bayesSmooth(
    positive: number,
    total: number,
    priorMean: number,
  ): number {
    const priorCount = 10.0;
    return (positive + priorCount * priorMean) / (total + priorCount);
  }

  private logScale(v: number): number {
    return Math.log1p(Math.max(v, 0)) / 10.0;
  }

  private stableBucket(val: number, mod: number): number {
    return (((val % mod) + mod) % mod) / mod;
  }

  private clamp(v: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, v));
  }
}
