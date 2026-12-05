import { describe, expect, it, vi } from "vitest";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import type { RecallChannel, RecallResult } from "./recall-channel";
import { RecallConfig } from "./recall-config";
import { RecallOrchestrator } from "./recall-orchestrator";

/**
 * 七路召回编排器的并发、归一化与稳定排序测试。以可控通道 Promise 模拟完成时序，
 * 锁定单通道失败隔离、跨通道去重和等分候选确定性顺序（对应 Java RecallOrchestratorTest）。
 */
describe("RecallOrchestratorTest", () => {
  // 测试点：编排器应先做路内 min-max 归一化再乘运行时权重，并跨通道去重保留高分组。
  // 预置：hot 分数量级(100/50)远大于 vector(0.9/0.7)，note1 双路命中；
  // 步骤：execute 后检查 channelCounts 与结果顺序；
  // 预期：两路各产出 2 条、note1 保留 vector 路（归一后 1.0×1.0 > 1.0×0.5）、
  // 零分候选按 noteId 升序决胜得到确定顺序 [1,2,3]。
  it("normalizesChannelScoresAppliesRuntimeWeightsAndDeduplicates", async () => {
    const hot = channel("hot", [
      { noteId: 1, channelId: "hot", score: 100.0 },
      { noteId: 2, channelId: "hot", score: 50.0 },
    ]);
    const vector = channel("vector", [
      { noteId: 1, channelId: "vector", score: 0.9 },
      { noteId: 3, channelId: "vector", score: 0.7 },
    ]);

    const orchestrator = new RecallOrchestrator(
      [hot, vector],
      configMock(),
      runtimeMock({ hotWeight: 0.5, vectorWeight: 1.0 }),
    );
    const result = await orchestrator.execute(7, "session");

    // channelCounts 记录去重前各路产出条数，用于观测通道健康。
    expect(result.channelCounts.get("hot")).toBe(2);
    expect(result.channelCounts.get("vector")).toBe(2);
    // note1 双路命中：hot 归一后 1.0×0.5=0.5，vector 1.0×1.0=1.0，保留 vector；
    // note2/note3 加权后同为 0 分，按 noteId 升序决胜得到确定顺序 [1,2,3]。
    expect(result.results().map((r) => r.noteId)).toEqual([1, 2, 3]);
    expect(result.results()[0].sourceChannel).toBe("vector");
    expect(result.results()[0].score).toBeCloseTo(1.0);
  });

  // 测试点：跨通道去重必须保留 follow 通道的 in-network 事实，即使胜出的来源是其他通道。
  // 预置：follow 给 note1 低分但带 inNetwork=true，vector 给同一条更高分；
  // 步骤：execute；预期：来源保留 vector，inNetwork 仍为 true（用于重排关注加权）。
  it("preservesInNetworkFlagWhenAnotherChannelWinsDedup", async () => {
    const follow = channel("follow", [
      { noteId: 1, channelId: "follow", score: 0.1, inNetwork: true },
    ]);
    const vector = channel("vector", [
      { noteId: 1, channelId: "vector", score: 0.9 },
    ]);

    const result = await new RecallOrchestrator(
      [follow, vector],
      configMock(),
      runtimeMock({ followWeight: 0.5, vectorWeight: 1.0 }),
    ).execute(7, "session");

    expect(result.results()[0].sourceChannel).toBe("vector");
    expect(result.results()[0].inNetwork).toBe(true);
  });

  // 测试点：某通道 recall 同步抛错时不得中止其他通道，只记零候选。
  // 预置：hot 通道 recall 直接 throw（执行器饱和）+ vector 正常；
  // 步骤：execute 并检查计数与结果；
  // 预期：hot 计数 0、vector 照常产出、整体 resolve 而非 reject（故障隔离）。
  it("synchronousChannelSubmissionFailureDoesNotAbortOtherChannels", async () => {
    const rejected = {
      channelId: () => "hot",
      recall: () => {
        throw new Error("recall executor saturated");
      },
    } as unknown as RecallChannel;
    const vector = channel("vector", [
      { noteId: 3, channelId: "vector", score: 0.7 },
    ]);

    const result = await new RecallOrchestrator(
      [rejected, vector],
      configMock(),
      runtimeMock({}),
    ).execute(7, "session");

    // 故障通道计数为 0，健康通道照常产出；整体调用正常 resolve 而非 reject。
    expect(result.channelCounts.get("hot")).toBe(0);
    expect(result.channelCounts.get("vector")).toBe(1);
    expect(result.results().map((r) => r.noteId)).toEqual([3]);
  });

  // 测试点：全部候选等分时，通道完成顺序互换后最终顺序与来源归属必须完全一致。
  // 预置：两路 deferred 通道各含等分候选，分别以 vector 先/hot 先两种顺序 resolve；
  // 步骤：比较两次编排结果；
  // 预期：深度相等、note1 固定归属 channelId 更小的 hot、按 noteId 升序输出
  // [1,2,3]——去重决胜不受异步时序影响。
  it("tiedCandidatesRemainStableWhenChannelsCompleteInDifferentOrders", async () => {
    const vectorFirst = await executeTiedChannels(false);
    const hotFirst = await executeTiedChannels(true);

    // 两种完成顺序产出深度相等的结果：note1 双路等分时固定归属 channelId 更小的 hot。
    expect(vectorFirst).toEqual(hotFirst);
    // 等分候选按 noteId 升序输出，顺序完全确定。
    expect(vectorFirst.map((r) => r.noteId)).toEqual([1, 2, 3]);
    expect(vectorFirst[0].sourceChannel).toBe("hot");
  });

  /** 构造等分异步通道并按参数控制完成顺序，返回一次完整编排结果。 */
  async function executeTiedChannels(hotCompletesFirst: boolean) {
    const hot = deferredChannel("hot");
    const vector = deferredChannel("vector");
    const execution = new RecallOrchestrator(
      [hot.channel, vector.channel],
      configMock(),
      runtimeMock({}),
    ).execute(7, "session");

    // 让出微任务队列，确保编排器的 execute 已挂起在两个 deferred promise 上。
    await Promise.resolve();

    const hotResults: RecallResult[] = [
      { noteId: 3, channelId: "hot", score: 1.0 },
      { noteId: 1, channelId: "hot", score: 1.0 },
    ];
    const vectorResults: RecallResult[] = [
      { noteId: 2, channelId: "vector", score: 1.0 },
      { noteId: 1, channelId: "vector", score: 1.0 },
    ];
    if (hotCompletesFirst) {
      hot.resolve(hotResults);
      vector.resolve(vectorResults);
    } else {
      vector.resolve(vectorResults);
      hot.resolve(hotResults);
    }
    return (await execution).results();
  }
});

/** 创建立即完成的固定结果通道，用于隔离编排算法与真实依赖。 */
function channel(id: string, results: RecallResult[]): RecallChannel {
  return {
    channelId: () => id,
    recall: vi.fn(async () => results),
  } as unknown as RecallChannel;
}

/** 创建由测试控制 Promise 的通道。 */
function deferredChannel(id: string): {
  channel: RecallChannel;
  resolve: (r: RecallResult[]) => void;
} {
  let resolve!: (r: RecallResult[]) => void;
  const promise = new Promise<RecallResult[]>((res) => {
    resolve = res;
  });
  return {
    channel: {
      channelId: () => id,
      recall: () => promise,
    } as unknown as RecallChannel,
    resolve,
  };
}

function configMock(): RecallConfig {
  return {
    isEnabled: vi.fn(() => true),
    getMaxCandidates: vi.fn(() => 10),
    getTimeoutMs: vi.fn(() => 1000),
    getWeight: vi.fn(() => 1.0),
  } as unknown as RecallConfig;
}

function runtimeMock(
  weights: Record<string, number>,
): RecommendationConfigService {
  return {
    getDouble: vi.fn(
      async (_section: string, key: string, defaultValue: number) =>
        weights[key] ?? defaultValue,
    ),
  } as unknown as RecommendationConfigService;
}
