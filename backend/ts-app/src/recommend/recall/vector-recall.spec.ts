import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { NoteRepository } from "../repository/note.repository";
import { VectorRecall } from "./vector-recall";

/**
 * 向量召回数据库降级路径测试。模拟 pgvector 与 Redis 候选均不可用，核验最终新鲜度查询
 * 仍强制 APPROVED + PUBLIC 可见性条件，防止降级时泄露不可推荐笔记（对应 Java VectorRecallTest）。
 */
describe("VectorRecallTest", () => {
  // 测试点：pgvector 与 Redis 候选均不可用时，数据库新鲜度降级查询应只取 APPROVED+PUBLIC。
  // 预置：zrevrange 返回 null（两路候选缺失）+ findTop30 返回 note 42；
  // 步骤：recall 后检查降级路径调用；
  // 预期：结果 [42]、findTop30 以 ("APPROVED","PUBLIC") 恰调用一次、
  // zrevrange 被尝试两次——降级时不泄露不可推荐笔记。
  it("databaseRecencyFallbackRequestsOnlyApprovedPublicNotes", async () => {
    const db = {
      selectFrom: vi.fn(() => chainable([])),
    } as unknown as Db;
    const zrevrange = vi.fn(async () => null);
    const redis = { zrevrange } as unknown as RedisClient;
    const findTop30 = vi.fn(async () => [{ id: 42, created_at: new Date() }]);
    const notes = {
      findTop30ByStatusAndVisibilityOrderByCreatedAtDesc: findTop30,
    } as unknown as NoteRepository;

    const recall = new VectorRecall(redis, notes, db);
    const results = await recall.recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(results.map((r) => r.noteId)).toEqual([42]);
    expect(findTop30).toHaveBeenCalledWith("APPROVED", "PUBLIC");
    expect(findTop30).toHaveBeenCalledTimes(1);
    expect(zrevrange).toHaveBeenCalledTimes(2);
  });
});

/** 可链式调用的 Kysely 查询构造器桩：selectFrom 之后的所有链式方法返回自身，execute 返回给定行集。 */
function chainable(rows: unknown[]) {
  const builder = {
    innerJoin: () => builder,
    select: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: () => builder,
    execute: async () => rows,
  };
  return builder;
}
