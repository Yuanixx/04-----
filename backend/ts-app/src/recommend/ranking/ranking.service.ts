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

/** 精排输出快照：笔记 ID、六目标加权几何平均后的最终分，以及各目标概率。 */
export interface RankedNote {
  noteId: number | null;
  finalScore: number;
  scores: Record<string, number>;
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

/**
 * 两阶段在线排序服务。粗排端点输出单分数并截取最多 500 个候选，精排端点输出六个目标概率；
 * 本类只校验 HTTP 响应契约，不验证服务端实际加载的模型类型或训练状态。融合权重从运行时配置读取。
 * 任一阶段的响应缺失、长度不符或概率非法时，该阶段整批使用确定性启发式兜底。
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
  private static readonly DEFAULT_WEIGHTS: Readonly<FusionWeights> = {
    ctr: 0.2,
    like: 0.2,
    collect: 0.3,
    dwell: 0.1,
    comment: 0.15,
    share: 0.05,
  };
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

    const weights = await this.loadFusionWeights(userId);
    const results: RankedNote[] = [];
    for (let i = 0; i < topCandidates.length && i < multiScores.length; i++) {
      const scores = multiScores[i];
      const candidate = topCandidates[i];
      // 循环条件已保证两数组都有第 i 项，守卫仅为满足 noUncheckedIndexedAccess。
      if (scores == null || candidate == null) {
        continue;
      }
      const finalScore = this.fuseScores(scores, weights);
      results.push({ noteId: candidate.noteId, finalScore, scores });
    }
    results.sort((a, b) => b.finalScore - a.finalScore);
    return results;
  }

  /** 对六个裁剪到 [0.001, 0.99] 的概率做加权几何平均。运行时非负权重会归一化；非有限值、负值或总和为零时使用默认权重。 */
  private fuseScores(
    scores: Record<string, number>,
    weights: Readonly<FusionWeights>,
  ): number {
    let product = 1.0;
    for (const target of RankingService.TARGETS) {
      const w = weights[target] ?? RankingService.DEFAULT_WEIGHTS[target];
      const s = this.clamp(scores[target] ?? 0.01, 0.001, 0.99);
      product *= Math.pow(s, w);
    }
    return product;
  }

  /**
   * 读取六目标融合权重：实验变体覆盖优先，其次运行时配置，最后默认权重。
   *
   * <p>覆盖键为 `{target}Weight`（如 `ctrWeight`），由实验 Hash 的
   * `override:{bucket}:{target}Weight` 提供；非有限值或负值回退默认权重，
   * 因此脏实验配置不会让几何平均变成 NaN。
   */
  private async loadFusionWeights(
    userId: number | null,
  ): Promise<Readonly<FusionWeights>> {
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
          RankingService.DEFAULT_WEIGHTS[target],
        ));
      if (!Number.isFinite(value) || value < 0) {
        value = RankingService.DEFAULT_WEIGHTS[target];
      }
      weights[target] = value;
      total += value;
    }
    if (total <= 0) {
      return RankingService.DEFAULT_WEIGHTS;
    }
    for (const target of RankingService.TARGETS) {
      weights[target] = weights[target] / total;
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
          const results: Record<string, number>[] = [];
          for (let i = 0; i < candidates.length; i++) {
            const scores: Record<string, number> = {};
            for (const target of RankingService.TARGETS) {
              // valid=true 已保证每个 target 都存在且长度一致；此处用安全读取兜底 0。
              scores[target] = parsedTargets.get(target)?.[i] ?? 0;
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
