/**
 * @file redis.provider.ts
 * @brief ioredis 客户端 Provider：按 AppConfig 构建 RedisClient 并导出 REDIS 令牌。
 * @description 应用唯一的 Redis 连接入口；timeoutMs 来自 AppConfig.redis。键约定：note:{id}:collect_count、user:{id}:tag_interests、rec:cold:tierN、search:hot_queries 等，跨模块共享时不得私改键名。
 */
/**
 * Redis 连接 provider：导出 REDIS 注入 token 与 RedisClient 类型。
 * 全应用共享单连接；lazyConnect 把首次建连推迟到第一条命令，避免启动期
 * Redis 未就绪直接崩溃。maxRetriesPerRequest=1 让调用方快速失败而非长时间挂起。
 */
import { FactoryProvider } from "@nestjs/common";
import Redis from "ioredis";
import { APP_CONFIG, AppConfig } from "../config/app-config";

/** NestJS 注入 token：注入得到全局共享的 ioredis 客户端。 */
export const REDIS = Symbol("REDIS");
export type RedisClient = Redis;

export const redisProvider: FactoryProvider = {
  provide: REDIS,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig) =>
    new Redis({
      host: config.redis.host,
      port: config.redis.port,
      connectTimeout: config.redis.timeoutMs,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    }),
};
