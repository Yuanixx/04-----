/**
 * @file search.module.ts
 * @brief search 模块装配：控制器、服务、消费者与 ES 客户端的注册。
 * @description 按 APP_ELASTICSEARCH_ENABLED 选择 ES 或数据库搜索实现注入同一接口；exports 暴露 SearchService 供索引事件处理复用。
 */
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { APP_CONFIG, loadAppConfig } from "../config/app-config";
import { dbProvider } from "../db/kysely";
import { kafkaProvider } from "../kafka/kafka.provider";
import { redisProvider } from "../redis/redis.provider";
import { elasticsearchClientProvider } from "./config/elasticsearch-client";
import { SearchIndexInitializer } from "./config/search-index-initializer";
import { SearchController } from "./controller/search.controller";
import { searchDlqSenderProvider } from "./event/search-dlq-sender";
import { SearchIndexConsumer } from "./event/search-index.consumer";
import { SearchIndexHandler } from "./event/search-index-handler";
import { NoteSearchRepository } from "./repository/note-search-repository";
import { DatabaseSearchService } from "./service/database-search.service";
import { SearchService } from "./service/search.service";

/**
 * 搜索模块：控制器 + ES 优先搜索服务 + 数据库降级服务 + 索引消费（手动 ack + DLQ）。
 * ES client 为可空 provider：app.elasticsearch.enabled=false 时提供 null，
 * SearchService 运行时回退 DatabaseSearchService；SearchIndexConsumer 在 ES 未启用时不连接。
 */
@Module({
  imports: [ConfigModule],
  controllers: [SearchController],
  providers: [
    // 从 NestJS ConfigModule 取出已加载的应用配置，以 APP_CONFIG token 对内发布。
    {
      provide: APP_CONFIG,
      useFactory: (configService: ConfigService) =>
        configService.get<ReturnType<typeof loadAppConfig>>("app"),
      inject: [ConfigService],
    },
    // 共享基础设施：Redis / Kafka / PostgreSQL 连接提供者。
    redisProvider,
    kafkaProvider,
    dbProvider,
    // 可空 ES 客户端：enabled=false 时注入 null，是整条降级链路的开关。
    elasticsearchClientProvider,
    // 启动期幂等创建 notes 索引的显式 mapping（term 过滤依赖 keyword 字段）。
    SearchIndexInitializer,
    // 领域层：ES 文档仓储、数据库降级实现、ES 优先搜索服务。
    NoteSearchRepository,
    DatabaseSearchService,
    SearchService,
    // 事件层：索引消费 handler、DLQ 生产者、手动 ack 消费者。
    SearchIndexHandler,
    searchDlqSenderProvider,
    SearchIndexConsumer,
  ],
  // 仅导出 SearchService：外部模块需要索引写入能力时复用，不泄漏内部实现。
  exports: [SearchService],
})
export class SearchModule {}
