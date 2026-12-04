import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import { SemanticRecall } from "./semantic-recall";

/**
 * 语义召回通道的多级数据源测试：用户向量优先、种子近邻降级、匿名与故障隔离。
 * 数据库用按别名分流的可链式桩替代，断言“哪条路径被走到”而不是 SQL 文本细节。
 */
describe("SemanticRecallTest", () => {
  // 测试点：用户向量存在时应直接返回 ANN 结果，不再触发种子近邻查询。
  // 预置：user_embedding 别名返回两行相似度；步骤：recall(userId=7)；
  // 预期：按输入顺序返回 [11,12] 且通道名为 semantic，user_like 查询未被调用。
  it("prefersUserVectorPathAndSkipsSeedFallback", async () => {
    const db = fakeDb({
      "user_embedding as ue": [
        { note_id: 11, similarity: 0.9 },
        { note_id: 12, similarity: 0.8 },
      ],
      "user_like as ul": [],
      "note_embedding as ne": [],
    });

    const results = await new SemanticRecall(db).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 10,
    });

    expect(results).toEqual([
      { noteId: 11, channelId: "semantic", score: 0.9 },
      { noteId: 12, channelId: "semantic", score: 0.8 },
    ]);
    expect(selectFromCalls(db)).toContain("user_embedding as ue");
    expect(selectFromCalls(db)).not.toContain("user_like as ul");
  });

  // 测试点：没有用户向量时应用最近点赞笔记作种子做 item-to-item 近邻。
  // 预置：用户向量路径空、种子返回 note 5、候选返回 21；步骤：recall；
  // 预期：结果为 [21]，且依次查询了 user_embedding、user_like、note_embedding 三张表。
  it("fallsBackToSeedNoteNeighbours", async () => {
    const db = fakeDb({
      "user_embedding as ue": [],
      "user_like as ul": [{ note_id: 5 }],
      "note_embedding as ne": [{ note_id: 21, similarity: 0.72 }],
    });

    const results = await new SemanticRecall(db).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 10,
    });

    expect(results).toEqual([
      { noteId: 21, channelId: "semantic", score: 0.72 },
    ]);
    expect(selectFromCalls(db)).toEqual([
      "user_embedding as ue",
      "user_like as ul",
      "note_embedding as ne",
    ]);
  });

  // 测试点：匿名用户没有可用语义向量，应直接返回空且不查库。
  // 预置：userId=null；步骤：recall；预期：结果为空、selectFrom 未被调用。
  it("returnsNothingForAnonymousUser", async () => {
    const db = fakeDb({});
    const results = await new SemanticRecall(db).recall({
      userId: null,
      sessionId: "anonymous",
      maxCandidates: 10,
    });
    expect(results).toEqual([]);
    expect(selectFromCalls(db)).toEqual([]);
  });

  // 测试点：数据库异常只影响本通道，必须吞掉并返回空列表。
  // 预置：selectFrom 直接抛错；步骤：recall；预期：结果为 []（不向上抛）。
  it("swallowsDatabaseFailures", async () => {
    const db = {
      selectFrom: vi.fn(() => {
        throw new Error("pgvector unavailable");
      }),
    } as unknown as Db;
    await expect(
      new SemanticRecall(db).recall({
        userId: 7,
        sessionId: "session",
        maxCandidates: 10,
      }),
    ).resolves.toEqual([]);
  });

  // 测试点：驱动返回非法数值时逐行丢弃，不产出 NaN 分数。
  // 预置：一行 similarity=NaN、一行 note_id 非数字；步骤：recall；
  // 预期：结果只保留合法行。
  it("dropsRowsWithNonFiniteSimilarity", async () => {
    const db = fakeDb({
      "user_embedding as ue": [
        { note_id: 11, similarity: Number.NaN },
        { note_id: "abc", similarity: 0.5 },
        { note_id: 13, similarity: 0.4 },
      ],
      "user_like as ul": [],
      "note_embedding as ne": [],
    });

    const results = await new SemanticRecall(db).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 10,
    });

    expect(results.map((item) => item.noteId)).toEqual([13]);
  });
});

/** 记录 selectFrom 调用顺序，便于断言走了哪条数据源路径。 */
function selectFromCalls(db: Db): string[] {
  const spy = db.selectFrom as unknown as { mock: { calls: unknown[][] } };
  return spy.mock.calls.map((call) => String(call[0]));
}

/** 按表别名返回不同行集的可链式 Kysely 桩。 */
function fakeDb(rowsByAlias: Record<string, unknown[]>): Db {
  return {
    selectFrom: vi.fn((alias: string) => chainable(rowsByAlias[alias] ?? [])),
  } as unknown as Db;
}

/** 链式方法全部返回自身，execute 返回预设行集。 */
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
