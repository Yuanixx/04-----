/**
 * @file kafka-publisher.ts
 * @brief KafkaPublisher：fire-and-forget 的 send(topic, key, value) 发布器。
 * @description 对应 Java KafkaTemplate.send；序列化失败同步抛出，连接层错误经日志记录不阻断主流程。未装配（null）时调用方应降级告警——collect_event 等可选事件路径依赖该语义。
 */
import { Inject, Injectable } from "@nestjs/common";
import { Partitioners, Producer } from "kafkajs";
import { toErrorMessage } from "../common/utils/errors";
import { KAFKA, KafkaClient } from "./kafka.provider";

/**
 * Kafka 事件发布器。与 Java kafkaTemplate.send(...) 对齐：fire-and-forget、尽力投递，
 * 投递失败只记日志不影响主流程；value 序列化失败同样只记日志（发布发生在业务事务提交
 * 之后，序列化异常不应让已持久化的业务操作返回 500）。
 */
@Injectable()
export class KafkaPublisher {
  /** 惰性创建并缓存的 producer；null 表示尚未创建或上次连接失败需重建。 */
  private producer: Producer | null = null;
  /** 进行中的 connect promise：并发 send 共享同一次连接尝试，避免重复建连。 */
  private connecting: Promise<void> | null = null;

  constructor(@Inject(KAFKA) private readonly kafka: KafkaClient) {}

  private async getProducer(): Promise<Producer | null> {
    if (!this.producer) {
      // 显式指定 DefaultPartitioner（murmur2，与 Java kafkaTemplate.send 分区算法一致），消除对 kafkajs 默认分区器的版本依赖
      this.producer = this.kafka.producer({
        createPartitioner: Partitioners.DefaultPartitioner,
      });
      this.connecting = this.producer.connect().catch((err) => {
        console.warn("[kafka] producer connect failed:", toErrorMessage(err));
        this.connecting = null;
        // 连接失败的 producer 不可复用：清空引用，让下一次 send 重新创建并重试连接，
        // 否则失败一次后所有后续事件都会永远走同一个死 producer。
        this.producer = null;
        return undefined;
      });
    }
    if (this.connecting) {
      await this.connecting;
      // 连接成功后清空，避免后续 send 反复 await 已完成的旧 promise。
      this.connecting = null;
    }
    return this.producer;
  }

  /**
   * 发布事件（fire-and-forget）：value 为对象时 JSON 序列化，字符串原样发送；
   * key 用于分区路由（同 key 进同一分区保证局部有序），缺省时由分区器决定。
   * 任何失败只记 warn 日志，绝不向调用方抛错。
   */
  async send(
    topic: string,
    key: string | null | undefined,
    value: unknown,
  ): Promise<void> {
    try {
      await this.deliver(topic, key, value);
    } catch (err) {
      console.warn(`[kafka] send to ${topic} failed:`, toErrorMessage(err));
    }
  }

  /**
   * 与 {@link send} 相同的投递语义，但**向调用方抛错**：序列化为 null、producer 不可用、
   * broker 未确认都以异常形式暴露。outbox relay 必须用这个入口——它需要用真实的
   * broker ACK 来决定是否把 outbox 行标记为 PUBLISHED，吞异常的 send 会让投递失败
   * 被误记为成功，事件就此永久丢失。
   */
  async deliver(
    topic: string,
    key: string | null | undefined,
    value: unknown,
  ): Promise<void> {
    const payload = typeof value === "string" ? value : JSON.stringify(value);
    // JSON.stringify 对 undefined 返回 undefined（而非字符串），kafkajs 不接受 null 消息体；
    // 抛错而非静默跳过：调用方（outbox relay）据此把该行记为失败并保留原文。
    if (payload == null) {
      throw new Error(`value serialized to null for topic ${topic}`);
    }
    const producer = await this.getProducer();
    // getProducer 连接失败时返回 null 且不抛错：这里必须转成异常，
    // 否则 relay 会以为消息已发出并把 outbox 行标成 PUBLISHED。
    if (!producer) {
      throw new Error(`kafka producer unavailable for topic ${topic}`);
    }
    await producer.send({
      topic,
      messages: [{ key: key ?? undefined, value: payload }],
    });
  }
}
