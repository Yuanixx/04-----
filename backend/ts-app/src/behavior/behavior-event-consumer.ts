/**
 * @file behavior-event-consumer.ts
 * @brief 行为事件消费者：note_created/status_changed/exposure/dwell 四类事件的业务入口。
 * @description 故障语义核心不变量：只有业务成功或 DLQ 已持久化时才 acknowledge 原 offset；DLQ 发送失败则异常上抛且不 ack（Kafka 重投）。未知状态在任何 Redis 候选池变更前进入 DLQ，防止拼写错误扩大内容曝光。投影逻辑委托 BehaviorStateProjector，向量写入委托 VectorIndexService。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../common/utils/errors";
import type { SqlExecutor } from "../db/sql-executor";
import { SQL_EXECUTOR } from "../db/sql-executor";
import { NoteTagRepository } from "../note/repository/note-tag.repository";
import { VectorIndexService } from "../recommend/embedding/vector-index.service";
import type { RedisClient } from "../redis/redis.provider";
import { REDIS } from "../redis/redis.provider";
import { BEHAVIOR_DLQ_SENDER, BehaviorDlqSender } from "./behavior-dlq-sender";
import { BehaviorEventPayload } from "./behavior-event-payload";
import { BehaviorEventProcessor } from "./behavior-event-processor";
import { BehaviorStateProjector } from "./behavior-state-projector";

/** 手动 ack 边界，对应 Java 的 Spring Acknowledgment。 */
export interface BehaviorAck {
  acknowledge(): void | Promise<void>;
}

/** kafkajs eachMessage 的 ack 语义适配：把 commitOffsets 包装成 BehaviorAck 交给处理入口。 */
export class AcknowledgmentAdapter implements BehaviorAck {
  constructor(private readonly acknowledgeFn: () => void | Promise<void>) {}

  acknowledge(): void | Promise<void> {
    return this.acknowledgeFn();
  }
}

/**
 * 行为事件的 Kafka 监听入口（对应 Java BehaviorEventConsumer），负责解析消息、调用投影
 * 处理器并控制 manual ack 与 DLQ 顺序。
 *
 * <p>业务投影会跨 Redis、PostgreSQL 和向量索引写入，不存在分布式事务，也没有事件 ID 去重。
 * 因此成功时仅在全部同步处理完成后确认 offset；失败时先等待 DLQ broker 确认，再确认原消息。
 * DLQ 失败会把异常交回消费容器并保留原 offset。
 */
@Injectable()
export class BehaviorEventConsumer {
  static readonly DLQ_TOPIC = "behavior_dlq";

  private readonly eventProcessor: BehaviorEventProcessor;

  constructor(
    @Inject(REDIS) redis: RedisClient,
    @Inject(SQL_EXECUTOR) executor: SqlExecutor,
    @Inject(BEHAVIOR_DLQ_SENDER) private readonly dlqSender: BehaviorDlqSender,
    vectorIndexService: VectorIndexService,
    noteTagRepository: NoteTagRepository,
  ) {
    // 与 Java 构造一致：组装仅供该监听器使用的业务投影协作者。
    const stateProjector = new BehaviorStateProjector(redis, noteTagRepository);
    this.eventProcessor = new BehaviorEventProcessor(
      stateProjector,
      executor,
      vectorIndexService,
      noteTagRepository,
    );
  }

  async onLikeEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectLike(event),
    );
  }

  async onFollowEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectFollow(event),
    );
  }

  async onExposureEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectExposure(event),
    );
  }

  async onNoteCreated(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectNoteCreated(event),
    );
  }

  async onCommentEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectComment(event),
    );
  }

  async onCollectEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectCollect(event),
    );
  }

  async onShareEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectShare(event),
    );
  }

  async onDwellEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectDwell(event),
    );
  }

  async onNoteStatusChanged(
    message: string,
    topic: string,
    ack: BehaviorAck,
  ): Promise<void> {
    await this.processEvent(message, topic, ack, (event) =>
      this.eventProcessor.projectNoteStatus(event),
    );
  }

  /**
   * 在进程内执行一次完整投影。这里不重试非幂等 increment，失败消息统一进入 DLQ 等待补偿。
   * 成功或 DLQ 已持久化后确认原 offset；DLQ 发送失败时异常向上传播，原 offset 保持未确认。
   */
  private async processEvent(
    message: string,
    topic: string,
    ack: BehaviorAck,
    handler: (event: BehaviorEventPayload) => Promise<void>,
  ): Promise<void> {
    try {
      const event = BehaviorEventPayload.parse(message);
      await handler(event);
      await ack.acknowledge();
    } catch (e) {
      console.error(
        `Event processing failed, sending to DLQ. topic=${topic}`,
        e,
      );
      // 必须先等 DLQ broker 确认；发送异常时原 offset 保持未确认并交回消费容器。
      await this.sendToDlq(message, topic, toErrorMessage(e));
      await ack.acknowledge();
    }
  }

  /** 将失败原文与来源写入 DLQ，最多等待 broker 五秒（对应 .get(5, TimeUnit.SECONDS)）。 */
  private async sendToDlq(
    originalMessage: string,
    originalTopic: string,
    errorMsg: string,
  ): Promise<void> {
    const dlqMessage = {
      originalTopic,
      originalMessage,
      error: errorMsg,
      timestamp: Date.now(),
    };
    try {
      await this.withTimeout(
        this.dlqSender.send(
          BehaviorEventConsumer.DLQ_TOPIC,
          JSON.stringify(dlqMessage),
        ),
        5000,
      );
    } catch (e) {
      throw new Error("Failed to persist behavior event to DLQ", { cause: e });
    }
  }

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("behavior DLQ send timed out")),
        ms,
      );
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Kafka 消费装配入口（最终装配时由协调者接线 kafkajs consumer，本模块不实现消费循环）：
   * 对应 Java @KafkaListener(topics={"like_event","follow_event","exposure_event","note_created",
   * "comment_event","collect_event","share_event","dwell_event","note_status_changed"},
   * groupId="recsys-behavior") + ack-mode=manual_immediate。
   * 接线模板：
   *   const consumer = kafka.consumer({ groupId: 'recsys-behavior' });
   *   await consumer.connect();
   *   await consumer.subscribe({ topic: 'like_event', ... }); // 9 个 topic，fromBeginning 取决于 autoOffsetReset
   *   await consumer.run({ autoCommit: false, eachMessage: async ({ topic, partition, message }) => {
   *     const ack = new AcknowledgmentAdapter(() =>
   *       consumer.commitOffsets([{ topic, partition, offset: message.offset }]));
   *     const payload = message.value?.toString() ?? '';
   *     // 按 topic 分发到 onLikeEvent / onFollowEvent / onExposureEvent / onNoteCreated /
   *     // onCommentEvent / onCollectEvent / onShareEvent / onDwellEvent / onNoteStatusChanged
   *   }});
   */
  listen(): void {
    // 消费循环由协调者接线；本模块以可测的 processEvent/onXxxEvent 方法形式提供处理逻辑。
  }
}
