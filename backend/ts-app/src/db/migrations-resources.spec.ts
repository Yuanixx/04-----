import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listMigrations, resolveSqlDir } from "./migrations";

/**
 * 移植自 DatabaseMigrationResourceTest（Java 侧 tests/java/app/.../DatabaseMigrationResourceTest.java，
 * 该目录已随 Java 版删除，以下为其行为基线记录）。
 * 约束可执行迁移与开发基线 schema 的索引契约，防止新库与升级库漂移，并固定并发建索引的非事务执行配置。
 */
describe("database migration resources", () => {
  const sqlDir = resolveSqlDir();
  // 匹配 CREATE INDEX [CONCURRENTLY] IF NOT EXISTS <索引名>，捕获组取索引名。
  const INDEX_NAME =
    /CREATE\s+INDEX(?:\s+CONCURRENTLY)?\s+IF\s+NOT\s+EXISTS\s+(\w+)/i;

  /** 读取迁移目录下的资源文件；缺失时让断言失败并指明文件名。 */
  function resource(filename: string): string {
    const file = path.join(sqlDir, filename);
    expect(fs.existsSync(file), `missing resource: ${filename}`).toBe(true);
    return fs.readFileSync(file, "utf8");
  }

  /** 提取 SQL 中出现的全部索引名（循环 exec + 切片推进实现全局匹配）。 */
  function indexNames(sql: string): Set<string> {
    const names = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = INDEX_NAME.exec(sql)) !== null) {
      names.add(match[1]);
      sql = sql.slice(match.index + match[0].length);
    }
    return names;
  }

  // 测试点：V3 迁移的 12 个外键索引必须全部出现在基线 schema.sql 中。
  // 预置：读取 V3 迁移与 schema.sql 并提取各自索引名集合；
  // 步骤：以 V3 集合为期望逐一检查 schema 集合；
  // 预期：期望集恰 12 个且全部存在——新库直建 schema、老库走迁移，两条路径不漂移。
  it("schema contains every foreign key index from V3", () => {
    // V3 迁移里的 12 个外键索引必须全部出现在基线 schema.sql 中：
    // 新库直接建 schema、老库走迁移，两条路径的索引集合必须一致。
    const migration = resource("V3__index_foreign_key_columns.sql");
    const schema = resource("schema.sql");
    const expected = indexNames(migration);
    const actual = indexNames(schema);
    expect(expected.size).toBe(12);
    for (const name of expected) {
      expect(actual.has(name), `schema.sql is missing index ${name}`).toBe(
        true,
      );
    }
  });

  // 测试点：V4 应以 CONCURRENTLY 方式先删后建各 4 个索引，且 conf 关闭事务。
  // 预置：读取 V4 迁移与其 .conf 文件；步骤：统计语句数量与顺序、检查配置行；
  // 预期：DROP/CREATE 各 4 条、idx_user_created 先删后建（避免重跑冲突）、
  // executeInTransaction=false（CONCURRENTLY 不能在事务块内执行）。
  it("V4 builds all indexes concurrently outside a transaction", () => {
    // V4 是并发建索引迁移：4 删 4 建、先删后建（避免重跑冲突），
    // 且 .conf 必须关闭事务——CONCURRENTLY 语句不能在事务块内执行。
    const migration = resource("V4__index_user_management_queries.sql");
    const configuration = resource(
      "V4__index_user_management_queries.sql.conf",
    );
    const count = (value: string, needle: string): number =>
      value.split("\n").filter((line) => line.trim().startsWith(needle)).length;

    expect(count(migration, "DROP INDEX CONCURRENTLY IF EXISTS")).toBe(4);
    expect(count(migration, "CREATE INDEX CONCURRENTLY")).toBe(4);
    expect(
      migration.indexOf("DROP INDEX CONCURRENTLY IF EXISTS idx_user_created"),
    ).toBeLessThan(
      migration.indexOf("CREATE INDEX CONCURRENTLY idx_user_created"),
    );
    expect(
      configuration
        .split("\n")
        .map((l) => l.trim())
        .includes("executeInTransaction = false"),
    ).toBe(true);
  });

  // 测试点：TS 迁移 runner 应识别 V4 的 executeInTransaction=false，其余默认 true。
  // 预置：listMigrations 解析迁移目录；步骤：定位 V4 并遍历其余迁移；
  // 预期：V4.executeInTransaction===false、其余全部为 true（端到端验证解析逻辑）。
  it("the TS migration runner honors executeInTransaction=false for V4", () => {
    // 端到端验证解析逻辑：runner 必须识别 V4 的 conf 关闭事务，
    // 其余迁移默认全部包在事务中执行。
    const migrations = listMigrations(sqlDir);
    const v4 = migrations.find((m) => m.version === "4");
    expect(v4).toBeDefined();
    expect(v4!.executeInTransaction).toBe(false);
    for (const m of migrations.filter((m) => m.version !== "4")) {
      expect(m.executeInTransaction).toBe(true);
    }
  });
});
