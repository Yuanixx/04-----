/**
 * @file migrate.ts
 * @brief 迁移执行脚本：按版本序应用 V*.sql 并尊重 executeInTransaction 配置。
 * @description CLI 入口：listMigrations 解析迁移目录（含 .conf 的 executeInTransaction=false 标记），逐个在连接上执行；CONCURRENTLY 类语句必须在事务外运行。幂等性由迁移文件自身的 IF NOT EXISTS 保证。
 */
/**
 * 独立迁移入口（`npx tsx src/db/migrate.ts`）：读取环境配置后执行 runMigrations，
 * 输出已应用/跳过的版本号。失败以非零码退出，便于 CI/部署脚本感知。
 */
import "dotenv/config";
import { loadAppConfig } from "../config/app-config";
import { runMigrations } from "./migrations";

async function main(): Promise<void> {
  // 先加载 .env 再解析配置，保证 CLI 直跑时与容器内环境变量行为一致。
  const config = loadAppConfig();
  const result = await runMigrations({
    host: config.database.host,
    port: config.database.port,
    database: config.database.database,
    user: config.database.user,
    password: config.database.password,
  });
  console.log(
    `[migrate] applied=${result.applied.length} skipped=${result.skipped.length}`,
  );
  if (result.applied.length > 0) {
    console.log(`[migrate] applied versions: ${result.applied.join(", ")}`);
  }
}

main().catch((err) => {
  // 迁移失败必须以非零码退出，让 CI/CD 流水线感知并中止后续部署步骤。
  console.error("[migrate] failed:", err);
  process.exit(1);
});
