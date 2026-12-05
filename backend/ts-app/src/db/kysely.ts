/**
 * @file kysely.ts
 * @brief Kysely 单例工厂：创建并导出 DB 注入令牌、Db 类型与 sql 模板。
 * @description 应用唯一的数据库连接入口：按 AppConfig 构建 Kysely 实例并以 NestJS Provider 令牌暴露。原生 SQL 一律经 sql`` 模板防注入；getExecutor 暴露底层 executor 供需要 CompiledQuery 断言的场景使用。
 */
/**
 * Kysely 数据库单例工厂：导出 DB 注入 token、Db 类型与全表类型映射。
 *
 * 所有模块通过 `@Inject(DB)` 获取同一个连接池；原生 SQL 一律用此处再导出的
 * `sql` 模板标签，禁止绕过类型系统手拼字符串。表结构变更先改 db.types.ts，
 * 再同步本文件的 DB 接口，保持编译期与真实 schema 一致。
 */
import { FactoryProvider } from "@nestjs/common";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { APP_CONFIG, AppConfig } from "../config/app-config";
import * as tables from "./db.types";

// 常用 Kysely 类型助手再导出：各模块从此处统一取用，免于直接依赖 kysely 包路径。
export type {
  Selectable,
  Insertable,
  Updateable,
  Generated,
  ColumnType,
} from "kysely";
// 原生 SQL 模板标签再导出：手写 SQL 必须经 sql`...` 参数化，禁止字符串拼接。
export { sql } from "kysely";

/** 全表类型映射：键为表名，值为 db.types 中的行类型；新增表必须登记在此才能通过 Kysely 查询。 */
export interface DB extends Record<keyof typeof tables, never> {
  cc_user: tables.CcUser;
  note: tables.Note;
  note_image: tables.NoteImage;
  note_tag: tables.NoteTag;
  category: tables.Category;
  user_like: tables.UserLike;
  user_favorite: tables.UserFavorite;
  comment: tables.Comment;
  follow: tables.Follow;
  notification: tables.Notification;
  audit_task: tables.AuditTask;
  search_outbox: tables.SearchOutbox;
  penalty: tables.Penalty;
  config_history: tables.ConfigHistory;
  ab_test_reports: tables.AbTestReports;
  model_registry: tables.ModelRegistry;
  training_job: tables.TrainingJob;
  behavior_event: tables.BehaviorEvent;
  search_query: tables.SearchQuery;
  note_embedding: tables.NoteEmbedding;
  user_embedding: tables.UserEmbedding;
  user_feedback: tables.UserFeedback;
  user_share: tables.UserShare;
  topic: tables.Topic;
  note_topic: tables.NoteTopic;
  favorite_folder: tables.FavoriteFolder;
  user_message: tables.UserMessage;
  user_interest_tag: tables.UserInterestTag;
  note_report: tables.NoteReport;
  note_similarity: tables.NoteSimilarity;
}

export type Db = Kysely<DB>;
/** NestJS 注入 token：注入得到的是整个应用共享的单一 Kysely 实例（含连接池）。 */
export const DB = Symbol("DB");

const INT8_OID = 20;
const NUMERIC_OID = 1700;

/**
 * 契约映射：Java 端主键 Long、COUNT/SUM/AVG 聚合与 BigDecimal 在 JSON 中都是 number。
 * node-postgres 默认把 int8（bigint/bigserial 主外键及 COUNT/SUM 聚合）和 numeric（decimal）
 * 解析为字符串；这里在连接层统一转换为 JS number，保证所有响应路径（含 SQL_EXECUTOR
 * 原生 SQL 与 selectAll 行透传）一致，并使 db.types 的 number 声明与运行时值一致。
 * 本应用取值均在 2^53-1 安全整数范围内，无精度风险；binary 结果格式仍走默认解析。
 */
const pgTypeOverrides: pg.CustomTypesConfig = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if ((oid === INT8_OID || oid === NUMERIC_OID) && format !== "binary") {
      return (value: string) => {
        if (value == null) {
          return null;
        }
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : value;
      };
    }
    return pg.types.getTypeParser(oid, format);
  },
};

/** 用给定连接配置创建 Kysely 实例；每次调用新建独立 pg.Pool，生产路径请走 dbProvider 单例。 */
export function createDb(database: AppConfig["database"]): Db {
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        host: database.host,
        port: database.port,
        database: database.database,
        user: database.user,
        password: database.password,
        max: database.max,
        min: database.min,
        types: pgTypeOverrides,
      }),
    }),
  });
}

/** 全局 DB provider：按 APP_CONFIG 惰性建池，InfraModule 注册后所有模块共享同一实例。 */
export const dbProvider: FactoryProvider = {
  provide: DB,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig) => createDb(config.database),
};
