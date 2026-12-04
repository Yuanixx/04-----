import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import { AnnRepository } from "./ann-repository";
import { SEMANTIC_SPACE, TWO_TOWER_SPACE } from "./retrieval-space";

/**
 * 近邻查询契约测试：空间隔离、可见性过滤、种子选择与坏行过滤。
 * 用记录调用的可链式 Kysely 桩替代真实数据库，断言“查询带了哪些条件”，
 * 而不是复述 SQL 文本——这样重构查询写法不会误报，但漏掉空间/可见性条件一定会失败。
 */
describe("AnnRepository", () => {
  // 测试点：用户向量路径必须同时锁定空间与可见性，并把行映射成 (noteId, similarity)。
  // 预置：user_embedding 别名返回两行；步骤：nearestNotesByUserVector(two_tower)；
  // 预期：结果 [(11,0.9),(12,0.8)]，where 含 ue.model_name/model_version 与 n.status/n.visibility。
  it("queriesUserVectorWithinSpaceAndVisibleNotesOnly", async () => {
    const db = fakeDb({
      "user_embedding as ue": [
        { note_id: 11, similarity: 0.9 },
        { note_id: "12", similarity: "0.8" },
      ],
    });

    const results = await new AnnRepository(db).nearestNotesByUserVector(
      TWO_TOWER_SPACE,
      7,
      10,
    );

    expect(results).toEqual([
      { noteId: 11, similarity: 0.9 },
      { noteId: 12, similarity: 0.8 },
    ]);
    const wheres = whereCalls(db);
    expect(wheres).toContainEqual(["ue.user_id", "=", 7]);
    expect(wheres).toContainEqual(["ue.model_name", "=", "two-tower-v1"]);
    expect(wheres).toContainEqual(["ue.model_version", "=", "1"]);
    expect(wheres).toContainEqual(["n.status", "=", "APPROVED"]);
    expect(wheres).toContainEqual(["n.visibility", "=", "PUBLIC"]);
  });

  // 测试点：坏行（NaN 相似度、非数字笔记 ID）必须逐行丢弃，绝不把 NaN 传给排序层。
  it("dropsRowsWithNonFiniteValues", async () => {
    const db = fakeDb({
      "user_embedding as ue": [
        { note_id: 11, similarity: Number.NaN },
        { note_id: "abc", similarity: 0.5 },
        { note_id: 13, similarity: 0.4 },
      ],
    });

    const results = await new AnnRepository(db).nearestNotesByUserVector(
      TWO_TOWER_SPACE,
      7,
      10,
    );

    expect(results).toEqual([{ noteId: 13, similarity: 0.4 }]);
  });

  // 测试点：没有用户向量时不应继续查种子表，避免无谓的数据库往返。
  it("skipsSeedLookupWhenLimitIsZero", async () => {
    const db = fakeDb({
      "user_like as ul": [{ note_id: 5, created_at: new Date() }],
    });

    const results = await new AnnRepository(db).nearestNotesByUserSeed(
      TWO_TOWER_SPACE,
      7,
      0,
    );

    expect(results).toEqual([]);
    expect(selectFromCalls(db)).toEqual([]);
  });

  // 测试点：种子近邻要用“最新一条已在空间内的正反馈”作为查询点，并排除种子自身。
  // 预置：点赞 note 5（较旧）、收藏 note 9（较新）都带向量；note_embedding 返回邻居 21；
  // 预期：查询 note_embedding 时带 ne.note_id != 9，且种子查询按 created_at 倒序。
  it("usesNewestPositiveSeedAndExcludesIt", async () => {
    const db = fakeDb({
      "user_like as ul": [
        { note_id: 5, created_at: new Date("2026-01-01T00:00:00Z") },
      ],
      "user_favorite as uf": [
        { note_id: 9, created_at: new Date("2026-02-01T00:00:00Z") },
      ],
      "note_embedding as ne": [{ note_id: 21, similarity: 0.72 }],
    });

    const results = await new AnnRepository(db).nearestNotesByUserSeed(
      SEMANTIC_SPACE,
      7,
      10,
    );

    expect(results).toEqual([{ noteId: 21, similarity: 0.72 }]);
    expect(whereCalls(db)).toContainEqual(["ne.note_id", "!=", 9]);
    expect(whereCalls(db)).toContainEqual(["ne.model_name", "=", "sem-ngram-v1"]);
    expect(orderByCalls(db)).toContainEqual(["ul.created_at", "desc"]);
    expect(orderByCalls(db)).toContainEqual(["uf.created_at", "desc"]);
  });

  // 测试点：两类正反馈都没有命中空间内向量时，不应再发起近邻查询。
  it("returnsEmptyWhenNoSeedHasVectorInSpace", async () => {
    const db = fakeDb({});

    const results = await new AnnRepository(db).nearestNotesByUserSeed(
      TWO_TOWER_SPACE,
      7,
      10,
    );

    expect(results).toEqual([]);
    expect(selectFromCalls(db)).toEqual(["user_like as ul", "user_favorite as uf"]);
  });
});

/** 记录 selectFrom 调用顺序，便于断言走了哪条查询路径。 */
function selectFromCalls(db: Db): string[] {
  const spy = db.selectFrom as unknown as { mock: { calls: unknown[][] } };
  return spy.mock.calls.map((call) => String(call[0]));
}

/** 收集 where 条件参数，断言空间/可见性过滤是否到位。 */
function whereCalls(db: Db): unknown[][] {
  return (db as unknown as { whereCalls: unknown[][] }).whereCalls;
}

/** 收集 orderBy 参数，断言种子选择的时间倒序口径。 */
function orderByCalls(db: Db): unknown[][] {
  return (db as unknown as { orderByCalls: unknown[][] }).orderByCalls;
}

/**
 * 按表别名返回不同行集的可链式 Kysely 桩。
 * `innerJoin` 的第二个参数可能是 onRef 回调，桩不执行它（真实语义由数据库保证）。
 */
function fakeDb(rowsByAlias: Record<string, unknown[]>): Db {
  const whereCalls: unknown[][] = [];
  const orderByCalls: unknown[][] = [];
  return {
    whereCalls,
    orderByCalls,
    selectFrom: vi.fn((alias: string) =>
      chainable(rowsByAlias[alias] ?? [], whereCalls, orderByCalls),
    ),
  } as unknown as Db;
}

/** 链式方法全部返回自身，execute 返回预设行集。 */
function chainable(
  rows: unknown[],
  whereCalls: unknown[][],
  orderByCalls: unknown[][],
) {
  const builder = {
    innerJoin: () => builder,
    select: () => builder,
    where: (...args: unknown[]) => {
      whereCalls.push(args);
      return builder;
    },
    orderBy: (...args: unknown[]) => {
      orderByCalls.push(args);
      return builder;
    },
    limit: () => builder,
    execute: async () => rows,
  };
  return builder;
}
