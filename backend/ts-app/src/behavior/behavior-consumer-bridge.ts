/**
 * @file behavior-consumer-bridge.ts
 * @brief Kafka 行为消费者接线桥：启动时 connect→subscribe→run 并做有界退避重连。
 * @description onApplicationBootstrap 按序完成三步接线，autoCommit=false 由手动 ack 承载 offset 提交。连接失败按 10s/20s/40s/60s 指数退避最多重试 4 次（共 5 次尝试）后放弃——绝不无限调度定时器占用资源。
 */
import { Inject, Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { Consumer } from "kafkajs";
import { toErrorMessage } from "../common/utils/errors";
import { KAFKA, KafkaClient } from "../kafka/kafka.provider";
import {
  AcknowledgmentAdapter,
  BehaviorEventConsumer,
} from "./behavior-event-consumer";

/** topic → 消费者方法名，对应 Java @KafkaListener(topics={...}) 的 9 个行为 topic。 */
const TOPIC_HANDLERS: Record<string, keyof BehaviorEventConsumer> = {
  like_event: "onLikeEvent",
  follow_event: "onFollowEvent",
  exposure_event: "onExposureEvent",
  note_created: "onNoteCreated",
  comment_event: "onCommentEvent",
  collect_event: "onCollectEvent",
  share_event: "onShareEvent",
  dwell_event: "onDwellEvent",
  note_status_changed: "onNoteStatusChanged",
};

/**
 * 行为事件 Kafka 消费装配（对应 Java @KafkaListener + ack-mode=manual_immediate 的容器接线）。
 * 与 Java 一致：先完成全部投影再确认 offset；DLQ 已持久化后确认原消息。
 * 连接失败按指数退避有限重试（最多 5 次、单次间隔最长 60s），仍失败则放弃本轮启动并记录错误，
 * 避免 Kafka 长期不可用时无限 setTimeout 重连消耗资源；应用本身不受影响。
 */
@Injectable()
export class BehaviorConsumerBridge implements OnApplicationBootstrap {
  private static readonly MAX_CONNECT_RETRIES = 5;
  private static readonly RETRY_BASE_DELAY_MS = 10_000;
  private static readonly RETRY_MAX_DELAY_MS = 60_000;

  private connectAttempts = 0;

  constructor(
    @Inject(KAFKA) private readonly kafka: KafkaClient,
    private readonly behaviorConsumer: BehaviorEventConsumer,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const consumer: Consumer = this.kafka.consumer({
      groupId: "recsys-behavior",
    });
    try {
      await consumer.connect();
      await consumer.subscribe({ topics: Object.keys(TOPIC_HANDLERS) });
      await consumer.run({
        autoCommit: false,
        eachMessage: async ({ topic, partition, message }) => {
          const handler = TOPIC_HANDLERS[topic];
          if (!handler) {
            return;
          }
          const payload = message.value?.toString() ?? "";
          const ack = new AcknowledgmentAdapter(() =>
            consumer.commitOffsets([
              { topic, partition, offset: message.offset },
            ]),
          );
          await (
            this.behaviorConsumer[handler] as (
              message: string,
              topic: string,
              ack: AcknowledgmentAdapter,
            ) => Promise<void>
          )(payload, topic, ack);
        },
      });
      this.connectAttempts = 0;
      console.log(
        "[behavior] kafka consumer listening on 9 topics (group recsys-behavior)",
      );
    } catch (err) {
      // 连接、订阅或启动任一环节失败都走同一退避重试；已连接的 consumer 先尽力断开，
      // 避免重试时泄漏旧连接（mock 未提供 disconnect 时跳过）。
      if (typeof consumer.disconnect === "function") {
        await consumer.disconnect().catch(() => undefined);
      }
      this.connectAttempts += 1;
      if (this.connectAttempts >= BehaviorConsumerBridge.MAX_CONNECT_RETRIES) {
        console.error(
          `[behavior] kafka consumer setup failed after ${this.connectAttempts} attempts: ${toErrorMessage(err)}; consumer will not start`,
        );
        return;
      }
      const delay = Math.min(
        BehaviorConsumerBridge.RETRY_BASE_DELAY_MS *
          2 ** (this.connectAttempts - 1),
        BehaviorConsumerBridge.RETRY_MAX_DELAY_MS,
      );
      console.warn(
        `[behavior] kafka consumer setup failed (attempt ${this.connectAttempts}/${BehaviorConsumerBridge.MAX_CONNECT_RETRIES}): ${toErrorMessage(err)}; retrying in ${Math.round(delay / 1000)}s`,
      );
      setTimeout(() => void this.onApplicationBootstrap(), delay);
      return;
    }
  }
}
