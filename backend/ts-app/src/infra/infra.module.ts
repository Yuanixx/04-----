/**
 * @file infra.module.ts
 * @brief 基础设施聚合模块：Global 化导出 DB/Redis/Kafka 三个 Provider。
 * @description 把 KyselyDB、RedisProvider、KafkaProvider 组合为 @Global 模块，业务模块无需重复 import 即可注入 DB/REDIS/KAFKA 令牌。是所有持久化与消息中间件的唯一装配点。
 */
import { Global, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { APP_CONFIG, AppConfig } from "../config/app-config";
import { dbProvider, DB } from "../db/kysely";
import { SQL_EXECUTOR, sqlExecutorProvider } from "../db/sql-executor";
import { KAFKA, kafkaProvider } from "../kafka/kafka.provider";
import { KafkaPublisher } from "../kafka/kafka-publisher";
import { REDIS, redisProvider } from "../redis/redis.provider";
import { JwtTokenProvider } from "../security/jwt-token-provider";
import { RefreshTokenStore } from "../security/refresh-token-store";
import { SearchOutboxService } from "../outbox/search-outbox.service";

/**
 * 全局基础设施模块：集中提供 DB/REDIS/KAFKA/SQL_EXECUTOR/KafkaPublisher 与 JWT 安全组件。
 * 必须不依赖任何 feature module，且作为 AppModule 的第一个 imports 完成实例化。
 * 注意：@Global 仅把本模块注册为所有模块的隐式 import；provider 仍需显式 exports，
 * 否则 lookupComponentInImports 会因 exports 缺失而解析失败。
 */
@Global()
@Module({
  providers: [
    // APP_CONFIG 桥接：从 ConfigService 取出 main.ts 预载的 "app" 命名空间
    // （即 loadAppConfig 的解析结果），转成强类型注入 token。
    {
      provide: APP_CONFIG,
      useFactory: (configService: ConfigService) =>
        configService.get<AppConfig>("app"),
      inject: [ConfigService],
    },
    redisProvider,
    kafkaProvider,
    dbProvider,
    sqlExecutorProvider,
    KafkaPublisher,
    // JWT 组件手动 new 装配：构造参数来自配置（密钥/有效期），无其他依赖。
    {
      provide: JwtTokenProvider,
      useFactory: (config: AppConfig) =>
        new JwtTokenProvider(
          config.jwt.accessSecret,
          config.jwt.refreshSecret,
          config.jwt.accessExpirationMs,
          config.jwt.refreshExpirationMs,
        ),
      inject: [APP_CONFIG],
    },
    RefreshTokenStore,
    // 事务性 outbox：全局注册，因为事件发布点分布在 note / admin 等多个模块，
    // 让各模块各自复制一套 relay 只会产生重复投递与不一致的重试策略。
    SearchOutboxService,
  ],
  // @Global 不隐式导出 provider：其他模块要注入的令牌必须在此显式列出。
  exports: [
    APP_CONFIG,
    REDIS,
    KAFKA,
    DB,
    SQL_EXECUTOR,
    KafkaPublisher,
    JwtTokenProvider,
    RefreshTokenStore,
    SearchOutboxService,
  ],
})
export class InfraModule {}
