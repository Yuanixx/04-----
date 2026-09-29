import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { ExploreRecall } from "./explore-recall";

/**
 * 探索召回的候选读取方向测试。模拟分数为创建时间毫秒的 tier1 成员，断言读取的是
 * 最新合格成员而非最旧前缀，并按 (key, max, min, LIMIT 0, 2*maxCandidates) 形态调用
 * （对应 Java ExploreRecallTest）。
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

    const result = await new ExploreRecall(redis).recall({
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
});
