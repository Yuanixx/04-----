/**
 * @file search-index.consumer.ts
 * @brief 搜索索引 Kafka 消费者：订阅 note_created/status_changed 并手动 ack。
 * @description autoCommit=false，offset 提交完全由 handler 的 ack 决定；消费循环内异常不中断后续消息处理。
 */
import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Consumer } from "kafkajs";
import { toErrorMessage } from "../../common/utils/errors";
import { APP_CONFIG, AppConfig } from "../../config/app-config";
import { KAFKA, KafkaClient } from "../../kafka/kafka.provider";
import {
  SearchIndexHandler,
  SearchAcknowledgment,
} from "./search-index-handler";

/**
 * 搜索索引 Kafka 消费者，对应 Java @KafkaListener(topics={"note_created","note_status_changed"},
 * groupId="recsys-search") + ack-mode=manual_immediate 的 SearchIndexConsumer。
 * 只做 kafkajs 装配与 ack/DLQ 决策：处理逻辑在 SearchIndexHandler，成功 ack 推进 offset；
 * 失败由 handler 先写 search_index_dlq、broker 确认后再 ack；DLQ 失败时异常向上传播，
 * offset 不提交，后续重投。ES 未启用时不连接（对应 @ConditionalOnBean(SearchService.class)）。
 * 额外订阅 search_index_dlq 用于人工/自动重放：handler 重放成功才 ack，失败保留在 DLQ。
 */
@Injectable()
export class SearchIndexConsumer implements OnModuleInit, OnModuleDestroy {
  /** kafkajs Consumer 句柄：init 成功后才赋值；destroy 时据此优雅断开。 */
  private consumer: Consumer | null = null;

  constructor(
    @Inject(KAFKA) private readonly kafka: KafkaClient,
    private readonly handler: SearchIndexHandler,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    // ES 未启用时不连接 broker：没有索引写入能力，消费只会反复进 DLQ（对应 Java 条件装配）。
    if (!this.config.elasticsearch.enabled) {
      return;
    }
    // 固定消费组 recsys-search：组内多实例分区互斥，重启后从已提交 offset 续传。
    const consumer = this.kafka.consumer({
      groupId: "recsys-search",
    });
    await consumer.connect();
    // kafkajs v2 无 autoOffsetReset 配置：earliest 语义通过 subscribe(fromBeginning=true) 表达
    // （仅在无已提交 offset 时生效，对应 Java auto-offset-reset: earliest）。
    const fromBeginning = this.config.kafka.autoOffsetReset === "earliest";
    await consumer.subscribe({ topic: "note_created", fromBeginning });
    await consumer.subscribe({ topic: "note_status_changed", fromBeginning });
    // 第三个订阅：DLQ 重放入口，让失败消息有机会被再次处理。
    await consumer.subscribe({
      topic: SearchIndexHandler.DLQ_TOPIC,
      fromBeginning,
    });
    await consumer.run({
      // 手动 ack：只有 handler 成功（或 DLQ 已持久化）后才提交 offset。
      autoCommit: false,
      eachMessage: async ({ topic, partition, message }) => {
        // 消息体是 Buffer；空值按空串交给 handler，由解析失败统一走 DLQ。
        const payload = message.value?.toString() ?? "";
        // 构造手动 ack 句柄：commitOffsets 异步触发，失败仅告警——
        // 未提交的 offset 会在重启/rebalance 后重投，宁可重复不可丢失。
        const ack: SearchAcknowledgment = {
          acknowledge: () => {
            void consumer
              .commitOffsets([{ topic, partition, offset: message.offset }])
              .catch((err) => {
                console.warn(
                  `[search-index] offset commit failed: ${toErrorMessage(err)}`,
                );
              });
          },
        };
        // 按订阅的三个 topic 分发；await 保证处理完成后才回到 kafkajs 消费循环。
        if (topic === "note_created") {
          await this.handler.onNoteCreated(payload, topic, ack);
        } else if (topic === "note_status_changed") {
          await this.handler.onNoteStatusChanged(payload, topic, ack);
        } else if (topic === SearchIndexHandler.DLQ_TOPIC) {
          await this.handler.replayFromDlq(payload, topic, ack);
        } else {
          // 正常不会到达：未预期的 topic 只告警不 ack，便于人工介入。
          console.warn(`[search-index] unexpected topic: ${topic}`);
        }
      },
    });
    this.consumer = consumer;
  }

  async onModuleDestroy(): Promise<void> {
    // 优雅停机：主动离组让分区立即 rebalance 给其他实例，缩短消费停顿窗口。
    if (this.consumer) {
      await this.consumer.disconnect();
      this.consumer = null;
    }
  }
}
