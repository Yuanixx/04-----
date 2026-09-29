/**
 * @file search-dlq-sender.ts
 * @brief 搜索死信发送器：把索引失败事件信封投递到 search_index_dlq topic。
 * @description send 失败必须向上传播——消费侧据此不 ack 原 offset 让 Kafka 重投；信封含 originalTopic/originalMessage/error/timestamp 支持后续重放。
 */
import { FactoryProvider } from "@nestjs/common";
import { Partitioners, Producer } from "kafkajs";
import { KAFKA, KafkaClient } from "../../kafka/kafka.provider";

/** DI 注入 token：DLQ 专用生产者，与共享层通用 KafkaPublisher 相互独立，便于单独 mock。 */
export const SEARCH_DLQ_SENDER = Symbol("SEARCH_DLQ_SENDER");

/**
 * DLQ 发送边界，对应 Java KafkaTemplate<String, String>。send 返回的 Promise 在 broker
 * 确认后 resolve；SearchIndexHandler 必须 await 它，发送失败时保持原消息未确认。
 */
export interface SearchDlqSender {
  send(topic: string, value: string): Promise<unknown>;
}

/**
 * kafkajs producer 封装：懒连接、失败后可重连；send 的错误原样向上传播
 * （与 Java KafkaTemplate.send(...).get(5s) 同步等待 broker 确认的语义一致）。
 */
export const searchDlqSenderProvider: FactoryProvider = {
  provide: SEARCH_DLQ_SENDER,
  inject: [KAFKA],
  useFactory: (kafka: KafkaClient): SearchDlqSender => {
    // 显式指定 DefaultPartitioner（murmur2，与 Java kafkaTemplate.send 分区算法一致），消除对 kafkajs 默认分区器的版本依赖
    const producer: Producer = kafka.producer({
      createPartitioner: Partitioners.DefaultPartitioner,
    });
    // 连接缓存：闭包持有进行中的 connect Promise，实现“懒连接 + 全局复用”。
    let connectPromise: Promise<void> | null = null;
    async function ensureConnected(): Promise<void> {
      // 首次发送前才真正建连，避免模块加载期就占用 broker 连接资源。
      if (!connectPromise) {
        connectPromise = producer.connect();
      }
      try {
        await connectPromise;
      } catch (err) {
        // 建连失败则丢弃缓存的 Promise，下一次 send 会重新尝试连接。
        connectPromise = null;
        throw err;
      }
    }
    return {
      async send(topic: string, value: string): Promise<unknown> {
        // kafkajs 在 broker 确认后才 resolve，失败原样抛出——
        // 调用方（SearchIndexHandler）据此决定是否 ack 原 offset。
        await ensureConnected();
        return producer.send({ topic, messages: [{ value }] });
      },
    };
  },
};
