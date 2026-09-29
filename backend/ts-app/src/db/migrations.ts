/**
 * @file migrations.ts
 * @brief 迁移资源解析：定位 SQL 目录、列出迁移并解析 .conf 事务开关。
 * @description resolveSqlDir 兼容 ts 运行与编译产物两种布局；listMigrations 按版本号排序并读取同名 .conf 的 executeInTransaction=false。V3/V4 的索引契约有资源级测试锁定，防止新库与升级库漂移。
 */
/**
 * 轻量 SQL 迁移执行器（Flyway 风格）：扫描 `V<版本>__<描述>.sql` 文件，
 * 以 ts_migration_history 表记录已应用版本，并兼容历史 flyway_schema_history。
 * 每个迁移默认包在事务中执行；含 CONCURRENTLY 的语句通过同名 .conf 文件
 * 声明 executeInTransaction = false 改为逐条执行。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

/** 单个迁移文件的解析结果。 */
export interface MigrationFile {
  /** 版本号（文件名 V 后的数字，字符串形式）。 */
  version: string;
  /** 描述（双下划线后的部分），仅用于日志展示。 */
  description: string;
  filename: string;
  /** 是否包在事务中执行；由同名 .conf 侧车文件关闭（默认 true）。 */
  executeInTransaction: boolean;
  sql: string;
  /** SQL 内容的 sha256 指纹：入库留档，供人工比对已应用版本是否被改动。 */
  checksum: string;
}

export interface RunMigrationsOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** 只解析并报告将执行的版本，不真正写库（预演模式）。 */
  dryRun?: boolean;
}

/** Flyway 命名约定：V<数字>__<描述>.sql，如 V3__index_foreign_key_columns.sql。 */
const MIGRATION_PATTERN = /^V(\d+)__([\w-]+)\.sql$/;

/**
 * 按分号拆分 SQL 语句（保留空串外所有非空片段）。用于非事务迁移：
 * node-postgres 将多语句字符串经 simple query 发送时，PostgreSQL 会当作单个
 * 事务执行，导致 CONCURRENTLY 语句报错；逐条发送使每条在独立隐式事务中执行。
 */
export function splitStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 定位迁移 SQL 目录：优先 dist/db/sql（编译后），回退 src/db/sql（vitest/tsx 直跑）。
 */
export function resolveSqlDir(): string {
  const candidates = [
    path.resolve(__dirname, "sql"),
    path.resolve(process.cwd(), "src", "db", "sql"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Migration SQL directory not found (tried: ${candidates.join(", ")})`,
  );
}

/**
 * 列出并按版本号排序全部迁移文件。文件名必须匹配 V<数字>__<描述>.sql，
 * 否则被忽略；同目录 .conf 文件可关闭事务包裹。
 */
export function listMigrations(
  sqlDir: string = resolveSqlDir(),
): MigrationFile[] {
  const entries = fs
    .readdirSync(sqlDir)
    .filter((name) => MIGRATION_PATTERN.test(name));
  entries.sort((a, b) => {
    // 按数字比较版本号，保证执行顺序与语义顺序一致。
    const va = Number(MIGRATION_PATTERN.exec(a)![1]);
    const vb = Number(MIGRATION_PATTERN.exec(b)![1]);
    return va - vb;
  });
  return entries.map((filename) => {
    const match = MIGRATION_PATTERN.exec(filename)!;
    const version = match[1];
    const description = match[2];
    // 正则已保证捕获组存在，守卫仅为满足 noUncheckedIndexedAccess。
    if (version == null || description == null) {
      throw new Error(`Migration filename does not match pattern: ${filename}`);
    }
    // .conf 侧车文件：仅当显式写 executeInTransaction = false 时才关闭事务，
    // 用于 CREATE INDEX CONCURRENTLY 等禁止在事务内执行的语句。
    const confPath = path.join(sqlDir, `${filename}.conf`);
    const executeInTransaction = !(
      fs.existsSync(confPath) &&
      fs.readFileSync(confPath, "utf8").includes("executeInTransaction = false")
    );
    const sql = fs.readFileSync(path.join(sqlDir, filename), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    return {
      version,
      description,
      filename,
      executeInTransaction,
      sql,
      checksum,
    };
  });
}

/**
 * 判断某版本是否已应用：优先查自有历史表；再兼容 Java Flyway 遗留的
 * flyway_schema_history（表存在才查），保证从 Java 平滑过渡时不重跑迁移。
 */
async function isApplied(pool: pg.Pool, version: string): Promise<boolean> {
  const own = await pool.query(
    "SELECT 1 FROM ts_migration_history WHERE version = $1",
    [version],
  );
  if (own.rowCount) {
    return true;
  }
  const flyway = await pool.query(
    `SELECT 1 FROM pg_class WHERE relname = 'flyway_schema_history'`,
  );
  if (flyway.rowCount) {
    const fw = await pool.query(
      "SELECT 1 FROM flyway_schema_history WHERE version = $1",
      [version],
    );
    if (fw.rowCount) {
      return true;
    }
  }
  return false;
}

/**
 * 执行全部未应用迁移并返回 { applied, skipped } 版本列表。
 * 事务型迁移把 SQL 与历史记录写入放在同一事务，保证"执行成功但未登记"不会出现；
 * 非事务迁移逐条执行后单独登记，中途失败需人工检查已生效的语句。
 */
export async function runMigrations(
  options: RunMigrationsOptions,
): Promise<{ applied: string[]; skipped: string[] }> {
  const pool = new pg.Pool({
    host: options.host,
    port: options.port,
    database: options.database,
    user: options.user,
    password: options.password,
  });
  try {
    // 历史表不存在则创建：记录版本、checksum 与应用时间。
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ts_migration_history (
        version text PRIMARY KEY,
        description text NOT NULL,
        filename text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`,
    );
    const migrations = listMigrations();
    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of migrations) {
      if (await isApplied(pool, migration.version)) {
        skipped.push(migration.version);
        continue;
      }
      console.log(
        `[migrate] applying V${migration.version} ${migration.description}`,
      );
      if (options.dryRun) {
        // 预演模式：只登记"将要执行"，不真正写库。
        applied.push(migration.version);
        continue;
      }
      if (migration.executeInTransaction) {
        // 事务路径：SQL 与历史记录同事务提交，任一失败整体回滚。
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(migration.sql);
          await client.query(
            `INSERT INTO ts_migration_history (version, description, filename, checksum) VALUES ($1, $2, $3, $4)`,
            [
              migration.version,
              migration.description,
              migration.filename,
              migration.checksum,
            ],
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      } else {
        // 非事务路径：逐条发送（见 splitStatements 说明），历史记录单独写入。
        for (const statement of splitStatements(migration.sql)) {
          await pool.query(statement);
        }
        await pool.query(
          `INSERT INTO ts_migration_history (version, description, filename, checksum) VALUES ($1, $2, $3, $4)`,
          [
            migration.version,
            migration.description,
            migration.filename,
            migration.checksum,
          ],
        );
      }
      applied.push(migration.version);
    }
    return { applied, skipped };
  } finally {
    await pool.end();
  }
}
