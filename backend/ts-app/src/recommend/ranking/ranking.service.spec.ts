import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config/app-config";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import type { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";
import type { FeatureExtractor } from "../feature/feature-extractor";
import type { CandidateResult } from "../recall/recall-orchestrator";
import { RankingService } from "./ranking.service";

/**
 * 排序服务的降级行为测试。通过模拟特征抽取和模型客户端故障，验证匿名流量、批量结果缺失时
 * 仍对全部候选给出确定性分数，避免模型依赖抖动导致候选丢失或顺序随机化（对应 Java RankingServiceTest）。
 */
describe("RankingServiceTest", () => {
  // 每个用例结束后还原被 stubGlobal 替换的 fetch，避免污染其他测试。
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 测试点：rank 在匿名用户 + ML serving 不可达时应走确定性兜底且分数有限为正。
  // 预置：fetch 全局 stub 为拒绝（断网）+ 特征抽取返回合规维度；
  // 步骤：rank(null, [noteId=42])；
  // 预期：候选不丢失、ID 保持、finalScore 有限且 >0（几何平均不产出 0/NaN）。
  it("anonymousFeedUsesDeterministicFallbackWhenMlServingIsUnavailable", async () => {
    // 用全局 fetch stub 模拟断网，无需启动真实 HTTP 服务。
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const featureExtractor = {
      extractCoarseFeatures: vi.fn(async () => [new Float32Array(50)]),
      extractFineFeatures: vi.fn(async () => [new Float32Array(500)]),
      readNoteStats: vi.fn(async () => ({})),
    } as unknown as FeatureExtractor;
    const runtimeConfig = defaultRuntime();
    const candidate: CandidateResult = {
      noteId: 42,
      score: 0.8,
      sourceChannel: "hot",
    };
    const service = new RankingService(
      featureExtractor,
      runtimeConfig,
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(null, [candidate]);

    // 关键断言：候选不丢失、ID 保持、finalScore 有限且为正（几何平均不会产出 0 或 NaN）。
    expect(result).toHaveLength(1);
    expect(result[0].noteId).toBe(42);
    expect(Number.isFinite(result[0].finalScore)).toBe(true);
    expect(result[0].finalScore).toBeGreaterThan(0);
  });

  // 测试点：rank 在批量响应分数少于候选数时应整批走确定性回退而不丢弃候选。
  // 预置：serving 返回 200 但 scores 长度 1 < 候选数 2；
  // 步骤：rank(7, [41, 42])；
  // 预期：两条候选全部保留（排序后 [41,42]），破损批量响应不得截断第二条。
  it("incompleteModelBatchFallsBackWithoutDroppingCandidates", async () => {
    // 场景：serving 返回 200 但 scores 长度(1)少于候选数(2)——批量响应破损。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ scores: [0.9] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const featureExtractor = {
      extractCoarseFeatures: vi.fn(async () => [
        new Float32Array(50),
        new Float32Array(50),
      ]),
      extractFineFeatures: vi.fn(async () => [
        new Float32Array(500),
        new Float32Array(500),
      ]),
      readNoteStats: vi.fn(async () => ({})),
    } as unknown as FeatureExtractor;
    const runtimeConfig = defaultRuntime();
    const candidates: CandidateResult[] = [
      { noteId: 41, score: 0.8, sourceChannel: "hot" },
      { noteId: 42, score: 0.7, sourceChannel: "tag" },
    ];
    const service = new RankingService(
      featureExtractor,
      runtimeConfig,
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(7, candidates);

    // 两条候选只返回一个分数属于批量响应破损，整批必须走确定性回退，不能截断第二条。
    expect(result.map((r) => r.noteId).sort()).toEqual([41, 42]);
  });

  // 测试点：rank 在运行时权重损坏（NaN/-1）叠加 serving 不可达时分数仍须有效。
  // 预置：getDouble 返回 NaN 与 -1.0 + fetch 拒绝；
  // 步骤：rank(null, [noteId=42])；
  // 预期：候选保留且 finalScore 有限为正——坏权重必须回退默认值，
  // 否则加权几何平均产生 NaN。
  it("nonFiniteRuntimeWeightsFallBackToDefaults", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const featureExtractor = {
      extractCoarseFeatures: vi.fn(async () => [new Float32Array(50)]),
      extractFineFeatures: vi.fn(async () => [new Float32Array(500)]),
      readNoteStats: vi.fn(async () => ({})),
    } as unknown as FeatureExtractor;
    // 运行时配置返回 NaN/负值权重时，必须回退到默认权重，否则加权几何平均产生 NaN 分数。
    const runtimeConfig = {
      getDouble: vi.fn(async (_section: string, key: string) =>
        key === "ctrWeight" ? Number.NaN : -1.0,
      ),
      getString: vi.fn(
        async (_section: string, _key: string, defaultValue: string) =>
          defaultValue,
      ),
    } as unknown as RecommendationConfigService;
    const candidate: CandidateResult = {
      noteId: 42,
      score: 0.8,
      sourceChannel: "hot",
    };
    const service = new RankingService(
      featureExtractor,
      runtimeConfig,
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(null, [candidate]);

    expect(result).toHaveLength(1);
    expect(Number.isFinite(result[0].finalScore)).toBe(true);
    expect(result[0].finalScore).toBeGreaterThan(0);
  });

  // 测试点：融合权重必须按 targetWeight 键查询实验覆盖，覆盖值优先于运行时配置。
  // 预置：实验对 ctrWeight 返回 0.5、其余返回 null；fetch 拒绝；
  // 步骤：rank(7, [noteId=42])；
  // 预期：6 个目标各查一次覆盖（作用域 feed），且分数仍有限为正——
  // 覆盖只是权重来源之一，不能破坏几何平均。
  it("consultsExperimentOverridesForEveryFusionWeight", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const featureExtractor = {
      extractCoarseFeatures: vi.fn(async () => [new Float32Array(50)]),
      extractFineFeatures: vi.fn(async () => [new Float32Array(500)]),
      readNoteStats: vi.fn(async () => ({})),
    } as unknown as FeatureExtractor;
    const getOverride = vi.fn(async (_scope: string, _userId: number, key: string) =>
      key === "ctrWeight" ? 0.5 : null,
    );
    const service = new RankingService(
      featureExtractor,
      defaultRuntime(),
      { getOverride } as unknown as ExperimentAssignmentService,
      mlConfig(),
    );

    const result = await service.rank(7, [
      { noteId: 42, score: 0.8, sourceChannel: "hot" },
    ]);

    expect(getOverride).toHaveBeenCalledTimes(6);
    expect(getOverride.mock.calls.map((call) => call[2]).sort()).toEqual([
      "collectWeight",
      "commentWeight",
      "ctrWeight",
      "dwellWeight",
      "likeWeight",
      "shareWeight",
    ]);
    expect(getOverride.mock.calls.every((call) => call[0] === "feed")).toBe(true);
    expect(Number.isFinite(result[0]?.finalScore)).toBe(true);
  });

  // 测试点：模型请求必须使用配置里的绝对地址。Node 的 fetch 不接受相对路径，
  // 一旦退化成 "/v1/predict/coarse" 就会每次抛错并静默落入兜底，模型服务永远不会被调用。
  // 预置：fetch 按路径返回合法的 coarse/fine 批量响应；
  // 步骤：rank(7, [noteId=42])；
  // 预期：两次请求的 URL 都以 appConfig.ml.servingUrl 开头，且精排确实被调用。
  it("callsServingWithAbsoluteUrls", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.endsWith("/v1/predict/coarse")
        ? { scores: [0.9] }
        : {
            ctr: [0.5],
            like: [0.5],
            collect: [0.5],
            dwell: [0.5],
            comment: [0.5],
            share: [0.5],
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const featureExtractor = {
      extractCoarseFeatures: vi.fn(async () => [new Float32Array(50)]),
      extractFineFeatures: vi.fn(async () => [new Float32Array(500)]),
      readNoteStats: vi.fn(async () => ({})),
    } as unknown as FeatureExtractor;
    const service = new RankingService(
      featureExtractor,
      defaultRuntime(),
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(7, [
      { noteId: 42, score: 0.8, sourceChannel: "hot" },
    ]);

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toEqual([
      "http://ml-serving:8000/v1/predict/coarse",
      "http://ml-serving:8000/v1/predict/fine",
    ]);
    expect(result).toHaveLength(1);
  });

  // 测试点：linear 模式复刻 X 的 Final Score=Σ(weight×P)，高价值动作（评论）能压过低 CTR 候选。
  // 预置：41=评论 0.9/CTR 0.01，42=六目标全 0.2；步骤：linear 模式 rank；
  // 预期：41 排在 42 前；分数除以正权重总和后与几何分同量纲，不会暗中改变新鲜度混合权重。
  it("linearFusionRewardsHighValueActionsOverRawCtr", async () => {
    vi.stubGlobal("fetch", fineFetchMock(xProfileBody()));

    const service = new RankingService(
      twoCandidateExtractor(),
      linearRuntime(),
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(7, [
      { noteId: 41, score: 0.5, sourceChannel: "hot" },
      { noteId: 42, score: 0.4, sourceChannel: "tag" },
    ]);

    expect(result.map((r) => r.noteId)).toEqual([41, 42]);
    expect(result[0]?.finalScore).toBeGreaterThan(0.1);
  });

  // 测试点：同一个分数画像在几何模式下结论相反——几何平均会因 CTR 接近 0 而重罚 41。
  // 预置：与 linear 用例相同的六目标概率；步骤：默认 geometric 模式 rank；
  // 预期：42 排第一，证明两种融合不是同一种排序。
  it("geometricFusionPenalizesAnyNearZeroTarget", async () => {
    vi.stubGlobal("fetch", fineFetchMock(xProfileBody()));

    const service = new RankingService(
      twoCandidateExtractor(),
      defaultRuntime(),
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(7, [
      { noteId: 41, score: 0.5, sourceChannel: "hot" },
      { noteId: 42, score: 0.4, sourceChannel: "tag" },
    ]);

    expect(result.map((r) => r.noteId)).toEqual([42, 41]);
  });

  // 测试点：可选的负反馈头必须参与线性融合，并把候选压到正分偏移区（<0.001）。
  // 预置：41/42 正目标完全相同，41 多一个 notInterested=0.5；
  // 步骤：linear 模式 rank；预期：42 第一，41 的 finalScore 落入 (0,0.001)。
  it("negativeFeedbackHeadsPenalizeCandidatesInLinearMode", async () => {
    vi.stubGlobal(
      "fetch",
      fineFetchMock({
        ctr: [0.2, 0.2],
        like: [0.2, 0.2],
        collect: [0.2, 0.2],
        dwell: [0.2, 0.2],
        comment: [0.2, 0.2],
        share: [0.2, 0.2],
        notInterested: [0.5, 0.0],
      }),
    );

    const service = new RankingService(
      twoCandidateExtractor(),
      linearRuntime(),
      noExperiment(),
      mlConfig(),
    );

    const result = await service.rank(7, [
      { noteId: 41, score: 0.5, sourceChannel: "hot" },
      { noteId: 42, score: 0.4, sourceChannel: "tag" },
    ]);

    expect(result.map((r) => r.noteId)).toEqual([42, 41]);
    expect(result[0]?.scores.notInterested).toBe(0.0);
    expect(result[1]?.scores.notInterested).toBe(0.5);
    expect(result[1]?.finalScore).toBeGreaterThan(0.0);
    expect(result[1]?.finalScore).toBeLessThan(0.001);
  });

  // 测试点：linear 模式要同时读取六个正目标与五个负反馈的实验覆盖。
  // 预置：实验覆盖恒 null；步骤：rank；预期：11 次覆盖查询且包含 notInterestedWeight。
  it("linearModeConsultsNegativeWeightOverrides", async () => {
    vi.stubGlobal("fetch", fineFetchMock(xProfileBody()));
    const getOverride = vi.fn(async () => null);

    const service = new RankingService(
      twoCandidateExtractor(),
      linearRuntime(),
      { getOverride } as unknown as ExperimentAssignmentService,
      mlConfig(),
    );

    await service.rank(7, [
      { noteId: 41, score: 0.5, sourceChannel: "hot" },
      { noteId: 42, score: 0.4, sourceChannel: "tag" },
    ]);

    expect(getOverride).toHaveBeenCalledTimes(11);
    expect(getOverride.mock.calls.map((call) => call[2])).toContain(
      "notInterestedWeight",
    );
  });
});

/** getDouble 恒返调用方默认值，模拟"运行时未配置任何融合权重"的环境。 */
function defaultRuntime(): RecommendationConfigService {
  return {
    getDouble: vi.fn(
      async (_section: string, _key: string, defaultValue: number) =>
        defaultValue,
    ),
    getString: vi.fn(
      async (_section: string, _key: string, defaultValue: string) =>
        defaultValue,
    ),
  } as unknown as RecommendationConfigService;
}

/** 未进入任何实验：所有覆盖查询返回 null，权重完全取自运行时配置。 */
function noExperiment(): ExperimentAssignmentService {
  return {
    getOverride: vi.fn(async () => null),
  } as unknown as ExperimentAssignmentService;
}

/** 固定 serving 基地址，便于断言请求 URL 是绝对地址而不是相对路径。 */
function mlConfig(): AppConfig {
  return {
    ml: { servingUrl: "http://ml-serving:8000" },
  } as unknown as AppConfig;
}

/** 两个候选的线性模式配置：fusionMode=linear，其余数值返回调用方默认值。 */
function linearRuntime(): RecommendationConfigService {
  return {
    getDouble: vi.fn(
      async (_section: string, _key: string, defaultValue: number) =>
        defaultValue,
    ),
    getString: vi.fn(async (_section: string, key: string, defaultValue: string) =>
      key === "fusionMode" ? "linear" : defaultValue,
    ),
  } as unknown as RecommendationConfigService;
}

/** 两个候选的批量特征抽取器：粗排 50 维、精排 500 维，尺寸符合契约。 */
function twoCandidateExtractor(): FeatureExtractor {
  return {
    extractCoarseFeatures: vi.fn(async () => [
      new Float32Array(50),
      new Float32Array(50),
    ]),
    extractFineFeatures: vi.fn(async () => [
      new Float32Array(500),
      new Float32Array(500),
    ]),
    readNoteStats: vi.fn(async () => ({})),
  } as unknown as FeatureExtractor;
}

/** 粗排固定 [0.5,0.4]；精排返回给定六目标数组，模拟 serving 的批量响应。 */
function fineFetchMock(fine: Record<string, number[]>): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith("/v1/predict/coarse")
      ? { scores: [0.5, 0.4] }
      : fine;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

/** 41 号候选高评论低 CTR、42 号六目标均衡；用于证明两种融合模式的排序分歧。 */
function xProfileBody(): Record<string, number[]> {
  return {
    ctr: [0.01, 0.2],
    like: [0.2, 0.2],
    collect: [0.2, 0.2],
    dwell: [0.2, 0.2],
    comment: [0.9, 0.2],
    share: [0.2, 0.2],
  };
}
