import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { ItemCFRecall } from "./item-cf-recall";

/** 构造仅满足查询链的 Kysely 替身，execute 返回预置行集。 */
function createDb(rows: Array<{ note_id: number | string; cnt: number | string }>): Db {
  const builder: Record<string, unknown> = {};
  for (const method of [
    "selectFrom",
    "innerJoin",
    "select",
    "where",
    "groupBy",
    "orderBy",
    "limit",
  ]) {
    builder[method] = () => builder;
  }
  builder.execute = async () => rows;
  return builder as unknown as Db;
}

/** 构造只实现召回用到的 Redis 命令替身。 */
function createRedis(overrides: Partial<Record<string, unknown>>): RedisClient {
  return {
    lrange: vi.fn(async () => ["11", "22"]),
    zrevrange: vi.fn(async () => []),
    ...overrides,
  } as unknown as RedisClient;
}

const context = { userId: 7, sessionId: "session", maxCandidates: 3 };

describe("ItemCFRecallTest", () => {
  // 测试点：离线相似表存在时必须优先使用，且合并多种子后按相似度降序、排除种子自身。
  // 预置：种子 11 的邻居 [(12,0.9),(13,0.4)]，种子 22 的邻居 [(13,0.7),(11,0.8)]；
  // 步骤：maxCandidates=3 调用 recall；
  // 预期：返回 12(0.9) → 13(0.7) 的降序序列，11 作为种子被排除。
  it("prefersOfflineSimilarityTableAndMergesSeeds", async () => {
    const zrevrange = vi.fn(async (key: string) => {
      if (key === "rec:itemcf:sim:11") {
        return ["12", "0.9", "13", "0.4"];
      }
      if (key === "rec:itemcf:sim:22") {
        return ["13", "0.7", "11", "0.8"];
      }
      return [];
    });
    const db = createDb([]);
    const recall = new ItemCFRecall(createRedis({ zrevrange }), db);

    const result = await recall.recall(context);

    expect(result.map((item) => item.noteId)).toEqual([12, 13]);
    expect(result[0]?.score).toBeCloseTo(0.9, 6);
    expect(result[1]?.score).toBeCloseTo(0.7, 6);
    expect(result.some((item) => item.noteId === 11)).toBe(false);
    expect(zrevrange).toHaveBeenCalledWith("rec:itemcf:sim:11", 0, 2, "WITHSCORES");
  });

  // 测试点：离线表为空时回退在线共现，且分数按排名单调下降。
  // 预置：zrevrange 全空，SQL 返回两行共现；步骤：调用 recall；
  // 预期：返回 [31,32]，分数 1.0 与 0.5。
  it("fallsBackToCooccurrenceWhenOfflineTableIsEmpty", async () => {
    const db = createDb([
      { note_id: 31, cnt: 5 },
      { note_id: 32, cnt: 2 },
    ]);
    const recall = new ItemCFRecall(createRedis({}), db);

    const result = await recall.recall(context);

    expect(result.map((item) => item.noteId)).toEqual([31, 32]);
    expect(result[0]?.score).toBeCloseTo(1.0, 6);
    expect(result[1]?.score).toBeCloseTo(0.5, 6);
  });

  // 测试点：任一依赖异常时整路降级为空，不影响其它召回通道。
  // 预置：lrange 抛错；步骤：调用 recall；预期：返回空数组且不抛异常。
  it("returnsEmptyWhenDependenciesFail", async () => {
    const redis = createRedis({
      lrange: vi.fn(async () => {
        throw new Error("redis down");
      }),
    });
    const recall = new ItemCFRecall(redis, createDb([]));

    await expect(recall.recall(context)).resolves.toEqual([]);
  });

  // 测试点：非法种子成员被跳过，不影响其余种子展开。
  // 预置：lrange 返回 ["abc","11"]，离线表有 12；步骤：调用 recall；
  // 预期：仍返回 12。
  it("skipsInvalidSeedMembers", async () => {
    const zrevrange = vi.fn(async () => ["12", "0.6"]);
    const recall = new ItemCFRecall(
      createRedis({ lrange: vi.fn(async () => ["abc", "11"]), zrevrange }),
      createDb([]),
    );

    const result = await recall.recall(context);

    expect(result.map((item) => item.noteId)).toEqual([12]);
  });
});
