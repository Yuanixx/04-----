import { afterEach, describe, expect, it, vi } from "vitest";
import type { KafkaClient } from "../kafka/kafka.provider";
import { BehaviorConsumerBridge } from "./behavior-consumer-bridge";
import type { BehaviorEventConsumer } from "./behavior-event-consumer";

// 用例间隔离：还原真实定时器并复位所有 mock，防止 fake timers 与调用记录泄漏到后续用例。
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * BehaviorConsumerBridge 装配合同测试。
 * 合同点：①启动即按序完成 connect→subscribe→run 三步接线（autoCommit=false 承载手动 ack）；
 * ②Kafka 不可用时按指数退避最多重试 4 次（合计 5 次尝试）后放弃，绝不无限调度重连定时器。
 */
describe("BehaviorConsumerBridge", () => {
  /**
   * 构造被测桥接器与 kafkajs consumer 桩：connect 注入指定行为（成功或抛错），
   * subscribe/run/commitOffsets 为空实现 vi.fn，仅满足接口形状并记录调用次数。
   */
  function createBridge(connect: () => Promise<void>): {
    bridge: BehaviorConsumerBridge;
    consumer: {
      connect: ReturnType<typeof vi.fn>;
      subscribe: ReturnType<typeof vi.fn>;
      run: ReturnType<typeof vi.fn>;
    };
  } {
    const consumer = {
      connect: vi.fn(connect),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async () => undefined),
      commitOffsets: vi.fn(async () => undefined),
    };
    const kafka = { consumer: vi.fn(() => consumer) } as unknown as KafkaClient;
    const bridge = new BehaviorConsumerBridge(
      kafka,
      {} as BehaviorEventConsumer,
    );
    return { bridge, consumer };
  }

  // 测试点：首次连接成功时应一次性完成 connect→subscribe→run 三步接线。
  // 预置：connect 成功的 consumer 桩 + fake timers；步骤：onApplicationBootstrap；
  // 预期：三步各恰好一次（漏 subscribe 收不到消息，漏 run 则消息滞留），无重试路径。
  it("starts consuming when the first connect succeeds", async () => {
    vi.useFakeTimers();
    const { bridge, consumer } = createBridge(async () => undefined);

    await bridge.onApplicationBootstrap();
    // 三步各恰好一次：漏 subscribe 收不到消息，漏 run 则消息滞留不被消费。
    expect(consumer.connect).toHaveBeenCalledTimes(1);
    expect(consumer.subscribe).toHaveBeenCalledTimes(1);
    expect(consumer.run).toHaveBeenCalledTimes(1);
  });

  // 测试点：Kafka 长期宕机时应按 10s/20s/40s/60s 指数退避重试 4 次后放弃。
  // 预置：connect 恒抛 "broker offline" + fake timers；
  // 步骤：依次推进四个退避间隔直至终态，再推进 1 小时；
  // 预期：connect 共 5 次（1 初始 + 4 重试）且不再增长——绝不无限占用定时器。
  it("gives up after the bounded retry cap instead of retrying forever", async () => {
    vi.useFakeTimers();
    const { bridge, consumer } = createBridge(async () => {
      throw new Error("broker offline");
    });

    const done = bridge.onApplicationBootstrap();
    // 依次越过 10s/20s/40s/60s 四个退避间隔，逐一触发重试直至触顶。
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(40_000);
    await vi.advanceTimersByTimeAsync(60_000);
    // 等待启动流程到达终态（已放弃），确保后续推进时间不再产生任何副作用。
    await done;

    // 1 次初始尝试 + 4 次退避重试后放弃，不再无限调度定时器。
    expect(consumer.connect).toHaveBeenCalledTimes(5);

    // 继续推进大量时间也不会有新的连接尝试。
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(consumer.connect).toHaveBeenCalledTimes(5);
  });
});
