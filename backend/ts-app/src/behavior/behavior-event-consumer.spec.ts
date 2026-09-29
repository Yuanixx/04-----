import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type { SqlExecutor } from "../db/sql-executor";
import type { NoteTagRepository } from "../note/repository/note-tag.repository";
import type { VectorIndexService } from "../recommend/embedding/vector-index.service";
import type { RedisClient } from "../redis/redis.provider";
import {
  BehaviorEventConsumer,
  type BehaviorAck,
} from "./behavior-event-consumer";
import { BehaviorStateProjector } from "./behavior-state-projector";

/**
 * 行为消费者的事实来源、DLQ broker 确认与 manual ack 顺序回归测试
 * （1:1 移植 BehaviorEventConsumerTest.java 的 8 个测试）。ObjectMapper 由真实 JSON.parse
 * 承担；stateProjector 为真实实例 + mock redis/noteTagRepository；consumer 为真实实例 +
 * mock executor/vectorIndexService/dlqSender/ack。只有业务成功或 DLQ 已持久化时才确认原 offset。
 */
describe("BehaviorEventConsumer", () => {
  let mockPipeline: ReturnType<typeof createMockPipeline>;
  let redis: ReturnType<typeof createMockRedis>;
  let executor: ReturnType<typeof createMockExecutor>;
  let vectorIndexService: {
    generateDeterministicEmbedding: ReturnType<typeof vi.fn>;
    writeNoteEmbedding: ReturnType<typeof vi.fn>;
  };
  let noteTagRepository: { findTagsByNoteId: ReturnType<typeof vi.fn> };
  let dlqSender: {
    send: Mock<(topic: string, value: string) => Promise<unknown>>;
  };
  let ack: { acknowledge: Mock<() => void | Promise<void>> };
  let stateProjector: BehaviorStateProjector;
  let consumer: BehaviorEventConsumer;

  beforeEach(() => {
    mockPipeline = createMockPipeline();
    redis = createMockRedis(mockPipeline);
    executor = createMockExecutor();
    executor.update.mockResolvedValue(1);
    vectorIndexService = {
      generateDeterministicEmbedding: vi.fn(),
      writeNoteEmbedding: vi.fn(),
    };
    noteTagRepository = { findTagsByNoteId: vi.fn() };
    dlqSender = {
      send: vi.fn<(topic: string, value: string) => Promise<unknown>>(),
    };
    dlqSender.send.mockResolvedValue(undefined);
    ack = { acknowledge: vi.fn<() => void | Promise<void>>() };
    stateProjector = new BehaviorStateProjector(
      redis as unknown as RedisClient,
      noteTagRepository as unknown as NoteTagRepository,
    );
    consumer = new BehaviorEventConsumer(
      redis as unknown as RedisClient,
      executor as unknown as SqlExecutor,
      dlqSender,
      vectorIndexService as unknown as VectorIndexService,
      noteTagRepository as unknown as NoteTagRepository,
    );
  });

  // 测试点：标签兴趣在 NoteTag 持久记录存在时应优先读取它而非 Redis legacy 标签。
  // 预置：findTagsByNoteId 返回 ["java","ranking"]、zrange 返回空；
  // 步骤：decayAndUpdateUserTags(7, 42)；
  // 预期：恰好两次 zincrby（java/ranking 各 +1）、zadd/zrem/hget 均未被调用。
  it("userTagInterestsComeFromPersistentNoteTags", async () => {
    noteTagRepository.findTagsByNoteId.mockResolvedValue(["java", "ranking"]);
    redis.zrange.mockResolvedValue([]);

    await stateProjector.decayAndUpdateUserTags(7, 42);

    expect(noteTagRepository.findTagsByNoteId).toHaveBeenCalledWith(42);
    expect(redis.zincrby.mock.calls).toContainEqual([
      "user:7:tag_interests",
      1,
      "java",
    ]);
    expect(redis.zincrby.mock.calls).toContainEqual([
      "user:7:tag_interests",
      1,
      "ranking",
    ]);
    expect(redis.zincrby).toHaveBeenCalledTimes(2);
    expect(redis.zadd).not.toHaveBeenCalled();
    expect(redis.zrem).not.toHaveBeenCalled();
    expect(redis.hget).not.toHaveBeenCalled();
  });

  // 测试点：冷启动晋级时三个 ZSet 都应以创建时间戳为 score 写入。
  // 预置：hgetall 返回曝光 100/点击 11/created_at，zscore 编排 tier1 已在、其余缺失；
  // 步骤：updateColdStartTier(42)；
  // 预期：pipeline zadd 出现 (rec:cold:tier2, createdAt, "42")——
  // 召回层据此统一执行 72 小时过期判断。
  it("coldStartPromotionKeepsCreationTimestampAsSortedSetScore", async () => {
    const createdAt = Date.now() - 3_600_000;
    redis.hgetall.mockResolvedValue({
      exposure_count: "100",
      click_count: "11",
      created_at: String(createdAt),
    });
    redis.zscore
      .mockResolvedValueOnce("1")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await stateProjector.updateColdStartTier(42);

    const zaddCalls = mockPipeline.zadd.mock.calls as [
      string,
      number | string,
      string,
    ][];
    expect(
      zaddCalls.some(
        ([key, score, member]) =>
          key === "rec:cold:tier2" && score === createdAt && member === "42",
      ),
    ).toBe(true);
  });

  // 测试点：Redis pipeline 失败时应先成功写 DLQ，之后才允许确认原消息。
  // 预置：pipeline.exec 拒绝（"redis offline"）；步骤：onNoteCreated；
  // 预期：dlqSender.send 一次到 behavior_dlq、ack 一次，
  // 且 invocationCallOrder 证明 send 先于 ack。
  it("redisPipelineFailureGoesThroughDlqBeforeAcknowledgment", async () => {
    mockPipeline.exec.mockRejectedValue(new Error("redis offline"));

    await consumer.onNoteCreated(
      '{"noteId":42,"status":"PENDING"}',
      "note_created",
      ack,
    );

    expect(dlqSender.send).toHaveBeenCalledTimes(1);
    expect(dlqSender.send.mock.calls[0][0]).toBe("behavior_dlq");
    expect(ack.acknowledge).toHaveBeenCalledTimes(1);
    const sendOrder = dlqSender.send.mock.invocationCallOrder[0];
    const ackOrder = ack.acknowledge.mock.invocationCallOrder[0];
    expect(sendOrder).toBeLessThan(ackOrder);
  });

  // 测试点：DLQ broker 发送失败时异常应回到容器且禁止 ack，防止原消息永久丢失。
  // 预置：pipeline 失败 + dlqSender.send 拒绝（"kafka offline"）；
  // 步骤：onNoteCreated 并捕获异常；
  // 预期：reject 消息含 "DLQ"、acknowledge 未被调用。
  it("dlqBrokerFailureDoesNotAcknowledgeOriginalEvent", async () => {
    mockPipeline.exec.mockRejectedValue(new Error("redis offline"));
    dlqSender.send.mockRejectedValue(new Error("kafka offline"));

    await expect(
      consumer.onNoteCreated(
        '{"noteId":42,"status":"PENDING"}',
        "note_created",
        ack,
      ),
    ).rejects.toThrow(/DLQ/);

    expect(ack.acknowledge).not.toHaveBeenCalled();
  });

  // 测试点：PostgreSQL 行为事实写入失败也应先持久化 DLQ 再确认。
  // 预置：executor.update 拒绝（"postgres offline"）；步骤：onDwellEvent；
  // 预期：dlqSender.send 一次到 behavior_dlq、ack 一次——避免静默缺失训练事实。
  it("behaviorDatabaseFailureIsDurablyDeadLetteredBeforeAcknowledgment", async () => {
    executor.update.mockRejectedValue(new Error("postgres offline"));

    await consumer.onDwellEvent(
      '{"userId":7,"noteId":42,"dwellMs":0}',
      "dwell_event",
      ack,
    );

    expect(dlqSender.send).toHaveBeenCalledTimes(1);
    expect(dlqSender.send.mock.calls[0][0]).toBe("behavior_dlq");
    expect(ack.acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：未点击曝光应落为真实 view 负样本并保留 userId/noteId 字段顺序。
  // 预置：clicked=false 的曝光事件 + pipeline 成功；
  // 步骤：onExposureEvent；
  // 预期：一次 UPDATE 且参数为 [7, 42, "view", 0, 0, Date]、ack 恰一次。
  it("unclickedExposurePersistsAnObservedViewNegative", async () => {
    mockPipeline.exec.mockResolvedValue([]);

    await consumer.onExposureEvent(
      '{"userId":7,"noteId":42,"clicked":false}',
      "exposure_event",
      ack,
    );

    expect(executor.update).toHaveBeenCalledTimes(1);
    const params = executor.update.mock.calls[0][1] as unknown[];
    expect(params[0]).toBe(7);
    expect(params[1]).toBe(42);
    expect(params[2]).toBe("view");
    expect(params[3]).toBe(0);
    expect(params[4]).toBe(0);
    expect(params[5]).toEqual(expect.any(Date));
    expect(ack.acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：未知状态应在任何 Redis 候选池变更前进入 DLQ，防止拼写错误扩大内容曝光。
  // 预置：status="TYPO" 的事件；步骤：onNoteStatusChanged；
  // 预期：pipeline 未被调用、dlqSender.send 一次到 behavior_dlq、ack 恰一次。
  it("unknownStatusIsDeadLetteredWithoutMutatingRecommendationPools", async () => {
    await consumer.onNoteStatusChanged(
      '{"noteId":42,"status":"TYPO"}',
      "note_status_changed",
      ack,
    );

    expect(redis.pipeline).not.toHaveBeenCalled();
    expect(dlqSender.send).toHaveBeenCalledTimes(1);
    expect(dlqSender.send.mock.calls[0][0]).toBe("behavior_dlq");
    expect(ack.acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：DLQ 发送失败（以 Error 'Interrupted' 表达中断语义）应向上传播且不确认 offset。
  // 预置：pipeline 失败 + send 拒绝 "Interrupted"；步骤：onNoteCreated 并捕获；
  // 预期：reject 消息含 "DLQ"、acknowledge 未被调用。
  // （对应 Java interruptedDlqWaitRestoresInterruptAndDoesNotAcknowledge；
  // 线程中断位恢复在 JS 侧无对应物，故不移植。）
  it("dlqFailurePropagatesAndDoesNotAcknowledge", async () => {
    mockPipeline.exec.mockRejectedValue(new Error("redis offline"));
    dlqSender.send.mockRejectedValue(new Error("Interrupted"));

    await expect(
      consumer.onNoteCreated(
        '{"noteId":42,"status":"PENDING"}',
        "note_created",
        ack,
      ),
    ).rejects.toThrow(/DLQ/);

    expect(ack.acknowledge).not.toHaveBeenCalled();
  });
});

function createMockPipeline() {
  return {
    hincrby: vi.fn(),
    hset: vi.fn(),
    zadd: vi.fn(),
    zincrby: vi.fn(),
    zrem: vi.fn(),
    sadd: vi.fn(),
    srem: vi.fn(),
    lpush: vi.fn(),
    ltrim: vi.fn(),
    expire: vi.fn(),
    exec: vi.fn().mockResolvedValue([]),
  };
}

function createMockRedis(mockPipeline: ReturnType<typeof createMockPipeline>) {
  return {
    pipeline: vi.fn(() => mockPipeline),
    hget: vi.fn(),
    hgetall: vi.fn(),
    zrange: vi.fn(),
    zscore: vi.fn(),
    hincrby: vi.fn(),
    hset: vi.fn(),
    zadd: vi.fn(),
    zincrby: vi.fn(),
    zrem: vi.fn(),
    sadd: vi.fn(),
    srem: vi.fn(),
    lpush: vi.fn(),
    ltrim: vi.fn(),
    expire: vi.fn(),
  };
}

function createMockExecutor() {
  const executor = {
    queryForObject: vi.fn(),
    queryForList: vi.fn(),
    queryForMap: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  };
  executor.transaction.mockImplementation(
    async (fn: (tx: SqlExecutor) => Promise<unknown>) =>
      fn(executor as unknown as SqlExecutor),
  );
  return executor;
}
