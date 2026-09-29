import { CompiledQuery } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { Db } from "../../db/kysely";
import { RedisClient } from "../../redis/redis.provider";
import { createRedisMock } from "../../test-utils/redis-mock";
import { DatabaseSearchService } from "./database-search.service";

/**
 * Elasticsearch 关闭时数据库搜索降级实现的安全测试。捕获 SQL 与 Redis 调用，
 * 锁定分页参数先校验以及主查询、建议查询都只读取公开审核通过笔记，
 * 与 Java DatabaseSearchServiceTest 一一对应。
 */
/**
 * 最小 QueryExecutor mock：compileQuery 按 kysely RawNode 编译规则重建 SQL
 *（片段与 $N 参数占位符拼接），与 PostgreSQL 方言对原始 SQL 的编译结果一致。
 */
function createExecutorMock(executeQuery: ReturnType<typeof vi.fn>) {
  const executor = {
    transformQuery: <T>(node: T): T => node,
    compileQuery: (node: unknown) => {
      const raw = node as { sqlFragments?: string[]; parameters?: unknown[] };
      const fragments = raw.sqlFragments ?? [];
      const unwrap = (p: unknown): unknown =>
        p != null &&
        typeof p === "object" &&
        (p as { kind?: string }).kind === "ValueNode"
          ? (p as { value: unknown }).value
          : p;
      const parameters = (raw.parameters ?? []).map(unwrap);
      let sql = fragments[0] ?? "";
      for (let i = 0; i < parameters.length; i++) {
        sql += `$${i + 1}${fragments[i + 1] ?? ""}`;
      }
      return { sql, parameters, query: node };
    },
    executeQuery,
    stream: async function* () {},
    withPlugins: () => executor,
  };
  return executor;
}

describe("DatabaseSearchService", () => {
  function createService() {
    // SQL mock：COUNT 查询返回 0 行计数，其余查询返回空结果集。
    const executeQuery = vi.fn(async (compiled: CompiledQuery) =>
      compiled.sql.startsWith("SELECT COUNT")
        ? { rows: [{ count: "0" }] }
        : { rows: [] },
    );
    const dbMock = {
      getExecutor: () => createExecutorMock(executeQuery),
    } as unknown as Db;
    // Redis mock：显式 stub zincrby/ltrim 的默认返回值，其余走通用内存桩。
    const redis = Object.assign(createRedisMock(), {
      zincrby: vi.fn(async () => "1"),
      ltrim: vi.fn(async () => "OK"),
    });
    const service = new DatabaseSearchService(
      dbMock,
      redis as unknown as RedisClient,
    );
    return { executeQuery, redis, service };
  }

  // 场景 1：非法分页必须在触碰 SQL 与 Redis 之前被拒绝（安全前置校验）。
  it("invalid pagination is rejected before database or redis side effects", async () => {
    const { executeQuery, redis, service } = createService();

    await expect(service.search("java", "note", -1, 20, 7)).rejects.toThrow(
      "Page",
    );
    await expect(service.search("java", "note", 0, 101, 7)).rejects.toThrow(
      "Size",
    );

    // 断言零副作用：SQL 未执行、热词未累加。
    expect(executeQuery).not.toHaveBeenCalled();
    expect(redis.zincrby).not.toHaveBeenCalled();
  });

  // 场景 2：COUNT 与明细查询都必须带 APPROVED+PUBLIC 过滤，且匿名搜索只累计热词。
  it("count and result queries only read approved public notes", async () => {
    const { executeQuery, redis, service } = createService();

    const result = await service.search(" Java ", "note", 0, 20, null);

    // 断言查询词已归一化小写、匿名不写历史、恰好两条 SQL（COUNT + SELECT）。
    expect(redis.zincrby).toHaveBeenCalledWith("search:hot_queries", 1, "java");
    expect(redis.lpush).not.toHaveBeenCalled();
    expect(executeQuery).toHaveBeenCalledTimes(2);
    const [countCompiled, selectCompiled] = executeQuery.mock.calls.map(
      (call) => call[0] as CompiledQuery,
    );
    expect(countCompiled.sql).toContain("status = 'APPROVED'");
    expect(countCompiled.sql).toContain("visibility = 'PUBLIC'");
    expect(countCompiled.parameters).toEqual(["%java%", "%java%"]);
    expect(selectCompiled.sql).toContain("status = 'APPROVED'");
    expect(selectCompiled.sql).toContain("visibility = 'PUBLIC'");
    // 明细查询参数顺序：两个 LIKE 模式 + LIMIT + OFFSET；空库返回 total=0 空页。
    expect(selectCompiled.parameters).toEqual(["%java%", "%java%", 20, 0]);
    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
  });

  // 场景 3：建议查询同样强制 APPROVED+PUBLIC，前缀参数归一化为小写。
  it("suggestions only read approved public notes", async () => {
    const { executeQuery, service } = createService();

    await service.suggest("JA");

    expect(executeQuery).toHaveBeenCalledTimes(1);
    const compiled = executeQuery.mock.calls[0][0] as CompiledQuery;
    expect(compiled.parameters[0]).toBe("ja%");
    expect(compiled.sql).toContain("status = 'APPROVED'");
    expect(compiled.sql).toContain("visibility = 'PUBLIC'");
  });
});
