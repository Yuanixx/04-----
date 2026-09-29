/**
 * @file elasticsearch-client.ts
 * @brief Elasticsearch 客户端 Provider：按开关条件创建 @elastic/elasticsearch Client。
 * @description APP_ELASTICSEARCH_ENABLED=false（默认）时不建立连接，搜索自动走数据库降级路径；客户端注入令牌供 SearchService 与索引仓储使用。
 */
import { FactoryProvider } from "@nestjs/common";
import { Client } from "@elastic/elasticsearch";
import { APP_CONFIG, AppConfig } from "../../config/app-config";

/** DI 注入 token：用 Symbol 标识 ES 客户端，避免与其他基于类的 Provider token 冲突。 */
export const ELASTICSEARCH_CLIENT = Symbol("ELASTICSEARCH_CLIENT");
/** 客户端类型别名：直接复用 @elastic/elasticsearch 的 Client，注入处用它声明可空依赖。 */
export type ElasticsearchClient = Client;

/**
 * Elasticsearch 客户端条件装配入口，对应 Java ElasticsearchConfig（@ConditionalOnProperty
 * app.elasticsearch.enabled=true）。仅当 enabled=true 时创建真实 Client；关闭时提供 null，
 * 由 SearchService 运行时回退 DatabaseSearchService。本 provider 只控制依赖边界，
 * 不负责探活或运行期切换。
 */
export const elasticsearchClientProvider: FactoryProvider = {
  provide: ELASTICSEARCH_CLIENT,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig): ElasticsearchClient | null =>
    // enabled=true 才创建真实客户端；node 只取第一个 URI，与 Java 单节点配置语义一致。
    config.elasticsearch.enabled
      ? new Client({ node: config.elasticsearch.uris[0] })
      : null,
};
