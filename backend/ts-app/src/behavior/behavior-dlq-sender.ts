/**
 * @file behavior-dlq-sender.ts
 * @brief 行为死信队列发送器：把处理失败的事件信封投递到 behavior_dlq topic。
 * @description 封装原始 topic/message/error/timestamp 为 DLQ 信封并发送；send 失败必须向上传播（消费侧据此不 ack，让 Kafka 重投原消息），绝不吞错造成事件静默丢失。
 */
import { FactoryProvider } from "@nestjs/common";
import { Partitioners, Producer } from "kafkajs";
import { KAFKA, KafkaClient } from "../kafka/kafka.provider";

export const BEHAVIOR_DLQ_SENDER = Symbol("BEHAVIOR_DLQ_SENDER");

/**
 * DLQ 发送边界，对应 Java KafkaTemplate<String, String>。send 返回的 Promise 在 broker
 * 确认后 resolve；BehaviorEventConsumer 必须 await 它（对应 kafkaTemplate.send(...).get(5s)），
 * 发送失败时保持原消息未确认。
 */
export interface BehaviorDlqSender {
  send(topic: string, value: string): Promise<unknown>;
}

/**
 * kafkajs producer 封装：懒连接、失败后可重连；send 的错误原样向上传播
 * （与 Java KafkaTemplate.send(...).get(5s) 同步等待 broker 确认的语义一致）。
 */
export const behaviorDlqSenderProvider: FactoryProvider = {
  provide: BEHAVIOR_DLQ_SENDER,
  inject: [KAFKA],
  useFactory: (kafka: KafkaClient): BehaviorDlqSender => {
    // 显式指定 DefaultPartitioner（murmur2，与 Java kafkaTemplate.send 分区算法一致），消除对 kafkajs 默认分区器的版本依赖
    const producer: Producer = kafka.producer({
      createPartitioner: Partitioners.DefaultPartitioner,
    });
    let connectPromise: Promise<void> | null = null;
    async function ensureConnected(): Promise<void> {
      if (!connectPromise) {
        connectPromise = producer.connect();
      }
      try {
        await connectPromise;
      } catch (err) {
        connectPromise = null;
        throw err;
      }
    }
    return {
      async send(topic: string, value: string): Promise<unknown> {
        await ensureConnected();
        return producer.send({ topic, messages: [{ value }] });
      },
    };
  },
};
