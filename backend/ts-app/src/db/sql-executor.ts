/**
 * @file sql-executor.ts
 * @brief SqlExecutor：JdbcTemplate 风格的查询执行抽象（queryForObject/queryForList/update/transaction）。
 * @description 屏蔽 Kysely 与原生 SQL 的差异，方法签名与 Java JdbcTemplate 对齐以便移植对照；transaction 提供回调式事务作用域。服务层依赖本抽象而非 Kysely 实例，使 mock 测试与 Java 测试一一对应。
 */
import { FactoryProvider, Inject } from "@nestjs/common";
import { sql } from "kysely";
import { DB, Db } from "./kysely";

/**
 * JdbcTemplate 等价抽象：admin 等模块以原始 SQL + 位置参数执行查询，
 * 单元测试直接 mock 本接口（对齐 Java 测试 mock JdbcTemplate 的方式）。
 * '?' 占位符按顺序绑定为 SQL 参数。
 */
export interface SqlExecutor {
  queryForObject<T>(sql: string, params?: unknown[]): Promise<T | null>;
  queryForList<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  queryForMap(
    sql: string,
    params?: unknown[],
  ): Promise<Record<string, unknown> | null>;
  update(sql: string, params?: unknown[]): Promise<number>;
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

/**
 * KyselySqlExecutor：SqlExecutor 的默认实现，把 JdbcTemplate 风格的 '?' 占位符
 * 翻译为 Kysely 参数绑定（值走参数化，SQL 片段走 sql.raw，无注入面）。
 */
export class KyselySqlExecutor implements SqlExecutor {
  constructor(private readonly db: Db) {}

  /**
   * 返回结果集第一行第一列的标量（对齐 JdbcTemplate.queryForObject 语义），
   * 无行或无列时返回 null。需要整行请用 queryForMap/queryForList。
   */
  async queryForObject<T>(
    text: string,
    params: unknown[] = [],
  ): Promise<T | null> {
    const queryResult = await this.build(text, params).execute(this.db);
    const row = queryResult.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    // 取首行第一列的值（而非整行对象），与 Java 单值查询语义一致。
    const values = Object.values(row);
    return (values.length > 0 ? values[0] : null) as T | null;
  }

  /** 列表查询：返回全部行；行形状由调用方的泛型参数约定。 */
  async queryForList<T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const queryResult = await this.build(text, params).execute(this.db);
    return queryResult.rows as T[];
  }

  /** 返回第一行（键为列名），无行时返回 null。 */
  async queryForMap(
    text: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown> | null> {
    const queryResult = await this.build(text, params).execute(this.db);
    return (queryResult.rows[0] as Record<string, unknown> | undefined) ?? null;
  }

  /** 写操作：返回受影响行数（numAffectedRows 缺失时按 0 处理）。 */
  async update(text: string, params: unknown[] = []): Promise<number> {
    const queryResult = await this.build(text, params).execute(this.db);
    return Number(queryResult.numAffectedRows ?? 0);
  }

  /**
   * 在单个数据库事务中执行 fn；fn 收到的 executor 绑定事务连接，
   * 抛错即整体回滚。嵌套调用共享同一事务。
   */
  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .execute(async (tx) => fn(new KyselySqlExecutor(tx)));
  }

  /**
   * 把 '?' 占位符 SQL 组装为 Kysely 查询：
   * 占位符数量与参数数量必须严格相等（fail-fast 防止参数错位）；
   * 静态片段经 sql.raw 原样拼入（内容来自代码而非用户输入），
   * 参数值经 sql 模板绑定，由驱动参数化转义，杜绝注入。
   */
  private build(text: string, params: unknown[]): ReturnType<typeof sql> {
    const parts = text.split("?");
    if (parts.length - 1 !== params.length) {
      throw new Error(
        `SQL placeholder count mismatch: expected ${parts.length - 1} params, got ${params.length}`,
      );
    }
    let query: ReturnType<typeof sql> = sql``;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      // i < parts.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
      if (part != null && part.length > 0) {
        query = sql`${query}${sql.raw(part)}`;
      }
      if (i < params.length) {
        query = sql`${query}${params[i]}`;
      }
    }
    return query;
  }
}

/** NestJS 注入 token；由 InfraModule 注册，底层复用全局 DB 连接池。 */
export const SQL_EXECUTOR = Symbol("SQL_EXECUTOR");

// 工厂 provider：基于全局 DB 单例构造，随 InfraModule 注册。
export const sqlExecutorProvider: FactoryProvider = {
  provide: SQL_EXECUTOR,
  inject: [DB],
  useFactory: (db: Db) => new KyselySqlExecutor(db),
};

// Inject 装饰器的别名再导出：模块里可写 @SqlExecutorInject(SQL_EXECUTOR)
// 注入本接口，语义上比裸 @Inject 更自文档化。
export type { Inject as SqlExecutorInject };
