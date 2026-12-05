import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import { FollowRecall } from "./follow-recall";

/**
 * 关注召回的时间窗口与可见性条件测试。捕获构建出的查询调用，断言最近 7 天截止时间
 * 与 APPROVED + PUBLIC 过滤同时存在（对应 Java FollowRecallTest）。
 */
describe("FollowRecallTest", () => {
  // 测试点：关注召回应同时施加 7 天时间窗、APPROVED+PUBLIC 过滤、关注者过滤与 limit 配额。
  // 预置：Kysely 链式桩记录全部调用，execute 返回空行集；
  // 步骤：recall 后逐项检索 where/limit 参数；
  // 预期：主表 "note as n"、cutoff 落在调用前后采样的"7 天前"区间（±1s）、
  // status=APPROVED/visibility=PUBLIC/follower_id=7 三元组齐全、limit=20、结果为空。
  it("queriesOnlyTheLastSevenDaysOfApprovedPublicNotes", async () => {
    // 在调用前后各采样一次"7 天前"时间戳，断言 cutoff 落在两者之间（容忍 ±1s 时钟误差）。
    const before = Date.now() - 7 * 86400 * 1000;
    const stub = new BuilderStub();
    const selectFrom = vi.fn(() => stub);
    const db = { selectFrom } as unknown as Db;

    const result = await new FollowRecall(db).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });
    const after = Date.now() - 7 * 86400 * 1000;

    // 主表必须是带别名的 note，join follow 后按 follower 过滤。
    expect(selectFrom).toHaveBeenCalledWith("note as n");
    // 时间窗断言：created_at >= cutoff 且 cutoff 就是"现在减 7 天"。
    const createdWhere = stub.findWhere("n.created_at", ">=");
    expect(createdWhere).toBeDefined();
    const cutoff = createdWhere![2] as Date;
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after + 1000);
    // 资格白名单与关注关系过滤逐项核对参数三元组（列名、操作符、期望值）。
    expect(stub.findWhere("n.status", "=")).toEqual([
      "n.status",
      "=",
      "APPROVED",
    ]);
    expect(stub.findWhere("n.visibility", "=")).toEqual([
      "n.visibility",
      "=",
      "PUBLIC",
    ]);
    expect(stub.findWhere("f.follower_id", "=")).toEqual([
      "f.follower_id",
      "=",
      7,
    ]);
    // 截断配额透传 ctx.maxCandidates=20。
    expect(stub.findLimit()).toBe(20);
    // execute 返回空 rows，因此最终召回结果为空列表。
    expect(result).toEqual([]);
  });

  // 测试点：follow 通道必须把候选标记为 in-network，供重排做关注作者加权。
  // 预置：查询返回一条刚创建的笔记；步骤：recall；
  // 预期：noteId 透传、channelId=follow、score≈1（0 小时衰减）、inNetwork=true。
  it("marksFollowedAuthorCandidatesAsInNetwork", async () => {
    const rows = [{ id: 11, created_at: new Date() }];
    const db = rowsDb(rows);

    const result = await new FollowRecall(db).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.noteId).toBe(11);
    expect(result[0]?.channelId).toBe("follow");
    expect(result[0]?.score).toBeCloseTo(1.0, 5);
    expect(result[0]?.inNetwork).toBe(true);
  });
});

/** 返回固定行集的链式查询替身；Kysely 的 execute() 直接返回行数组，不是 { rows } 包装。 */
function rowsDb(rows: unknown[]): Db {
  const builder = {
    innerJoin: () => builder,
    select: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: () => builder,
    execute: async () => rows,
  };
  return { selectFrom: () => builder } as unknown as Db;
}

/** 记录每次链式调用的方法名与实参；execute 返回空行集，findWhere/findLimit 供断言检索。 */
class BuilderStub {
  private readonly calls: Array<[string, unknown[]]> = [];

  innerJoin(...args: unknown[]): this {
    this.calls.push(["innerJoin", args]);
    return this;
  }

  select(...args: unknown[]): this {
    this.calls.push(["select", args]);
    return this;
  }

  where(...args: unknown[]): this {
    this.calls.push(["where", args]);
    return this;
  }

  orderBy(...args: unknown[]): this {
    this.calls.push(["orderBy", args]);
    return this;
  }

  limit(...args: unknown[]): this {
    this.calls.push(["limit", args]);
    return this;
  }

  /** Kysely 的 execute() 直接返回行数组；返回 { rows } 会让生产代码在 for..of 处抛错，
   * 老用例因此把「通道降级为空」误当成「查询条件正确」，这里按真实契约修正。 */
  async execute(): Promise<unknown[]> {
    return [];
  }

  findWhere(column: string, op: string): unknown[] | undefined {
    for (const [method, args] of this.calls) {
      if (method === "where" && args[0] === column && args[1] === op)
        return args;
    }
    return undefined;
  }

  findLimit(): unknown {
    for (const [method, args] of this.calls) {
      if (method === "limit") return args[0];
    }
    return undefined;
  }
}
