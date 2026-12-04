import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { ExploreRecall } from "./explore-recall";

/**
 * 探索召回测试：tier1 读取方向、Beta 后验推导、Thompson 采样性质与同分决胜。
 * 随机源全部注入固定序列，保证断言可复现（不依赖 Math.random）。
 */
describe("ExploreRecallTest", () => {
  // 测试点：探索召回应读取最新合格 tier1 成员而非最旧前缀。
  // 预置：zrevrangebyscore 返回 note 42（score=创建毫秒）、hget 返回曝光 0；
  // 步骤：maxCandidates=2 调用 recall；
  // 预期：结果为 [42]，且调用形态为 (key,"+inf",cutoff,"WITHSCORES","LIMIT",0,4)
  // ——2*maxCandidates 的读取窗口保证跳过过期成员后仍有新鲜候选。
  it("readsNewestEligibleTierMembersInsteadOfTheOldestPrefix", async () => {
    const createdAt = Date.now() - 60 * 1000;
    const zrevrangebyscore = vi.fn(async () => ["42", String(createdAt)]);
    const redis = {
      zrevrangebyscore,
      hget: vi.fn(async () => "0"),
    } as unknown as RedisClient;

    const result = await new ExploreRecall(redis, () => 0.5).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 2,
    });

    expect(result.map((r) => r.noteId)).toEqual([42]);
    expect(zrevrangebyscore).toHaveBeenCalledWith(
      "rec:cold:tier1",
      "+inf",
      expect.any(Number),
      "WITHSCORES",
      "LIMIT",
      0,
      4,
    );
  });

  // 测试点：已起量内容（点击达阈值）不再占用探索预算。
  // 预置：两条候选，42 点击 100、43 点击 0；步骤：recall；
  // 预期：只返回 43。
  it("excludesCandidatesThatAlreadyReachedTheClickThreshold", async () => {
    const createdAt = Date.now() - 60 * 1000;
    const redis = {
      zrevrangebyscore: vi.fn(async () => [
        "42",
        String(createdAt),
        "43",
        String(createdAt),
      ]),
      hget: vi.fn(async (_key: string, field: string) => {
        if (field === "click_count") return _key.includes(":42:") ? "100" : "0";
        return "120";
      }),
    } as unknown as RedisClient;

    const result = await new ExploreRecall(redis, () => 0.5).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 5,
    });

    expect(result.map((r) => r.noteId)).toEqual([43]);
  });

  // 测试点：Beta 后验参数应由曝光/点击推导，并带 +1 均匀先验。
  // 预置：clicks=10, exposure=40；步骤：posterior；
  // 预期：alpha=11、beta=31（未点击=30）；负曝光与 NaN 被钳为 0。
  it("derivesPosteriorFromExposureAndClicks", () => {
    expect(ExploreRecall.posterior(10, 40)).toEqual({ alpha: 11, beta: 31 });
    expect(ExploreRecall.posterior(0, 0)).toEqual({ alpha: 1, beta: 1 });
    expect(ExploreRecall.posterior(Number.NaN, -5)).toEqual({
      alpha: 1,
      beta: 1,
    });
  });

  // 测试点：Thompson 采样的样本均值应收敛到后验均值（无偏）。
  // 预置：mulberry32 固定种子 20000 次 Beta(1,4) 采样；步骤：求均值；
  // 预期：与 0.2 的偏差 < 0.02——说明采样器没有系统性偏置。
  it("samplesBetaAroundThePosteriorMean", () => {
    const rng = mulberry32(20260819);
    let total = 0;
    const rounds = 20000;
    for (let index = 0; index < rounds; index++) {
      total += ExploreRecall.sampleBeta(1, 4, rng);
    }
    expect(total / rounds).toBeGreaterThan(0.18);
    expect(total / rounds).toBeLessThan(0.22);
  });

  // 测试点：采样值相同时按创建时间降序、noteId 升序决胜，结果可复现。
  // 预置：固定随机源使两个候选采样相同；步骤：recall；
  // 预期：更新的笔记 44 排在 43 之前。
  it("breaksTiesByRecencyWhenSamplesAreEqual", async () => {
    const older = Date.now() - 3600 * 1000;
    const newer = Date.now() - 60 * 1000;
    const redis = {
      zrevrangebyscore: vi.fn(async () => [
        "43",
        String(older),
        "44",
        String(newer),
      ]),
      hget: vi.fn(async () => "0"),
    } as unknown as RedisClient;

    const result = await new ExploreRecall(redis, () => 0.5).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 5,
    });

    expect(result.map((r) => r.noteId)).toEqual([44, 43]);
  });

  // 测试点：Redis 不可用时通道返回空列表，不向编排器抛错。
  // 预置：zrevrangebyscore 抛错；步骤：recall；预期：结果为空数组。
  it("returnsEmptyWhenRedisFails", async () => {
    const redis = {
      zrevrangebyscore: vi.fn(async () => {
        throw new Error("redis down");
      }),
      hget: vi.fn(async () => "0"),
    } as unknown as RedisClient;

    await expect(
      new ExploreRecall(redis).recall({
        userId: 7,
        sessionId: "session",
        maxCandidates: 5,
      }),
    ).resolves.toEqual([]);
  });
});

/** 确定性 PRNG（mulberry32），让统计断言在 CI 上稳定复现。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
