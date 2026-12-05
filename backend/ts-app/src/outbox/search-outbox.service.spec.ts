import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config/app-config";
import type { SqlExecutor } from "../db/sql-executor";
import type { KafkaPublisher } from "../kafka/kafka-publisher";
import { SearchOutboxService } from "./search-outbox.service";

/**
 * outbox 的核心契约：事件与业务同事务落库、relay 只在 broker 确认后标 PUBLISHED、
 * 失败按指数退避改期、达到上限置 FAILED 停止自动重试。
 * 这些行为决定了「提交成功是否等于事件最终一定投递」，所以逐条锁定。
 */
describe("SearchOutboxService", () => {
  /** 固定配置：关闭定时器（测试只手动调 relayOnce），maxAttempts=2 便于覆盖停放分支。 */
  const config = {
    outbox: {
      enabled: false,
      relayIntervalMs: 1000,
      batchSize: 10,
      maxAttempts: 2,
    },
  } as AppConfig;

  /** 构造服务与两个 mock：SqlExecutor 承载全部 SQL，KafkaPublisher 用 deliver 暴露真实结果。 */
  function createService() {
    const executor = {
      queryForList: vi.fn(),
      queryForObject: vi.fn(),
      queryForMap: vi.fn(),
      update: vi.fn().mockResolvedValue(1),
      transaction: vi.fn(),
    } as unknown as SqlExecutor;
    const publisher = {
      deliver: vi.fn(),
      send: vi.fn(),
    } as unknown as KafkaPublisher;
    const service = new SearchOutboxService(executor, config, publisher);
    return { executor, publisher, service };
  }

  // 测试点：写 outbox 的 SQL 必须把 payload 序列化成 jsonb 参数，key/aggregate 不变形。
  // 预置：update 桩返回 1；步骤：enqueueViaExecutor；预期：占位符与参数一一对应。
  it("enqueueViaExecutor persists the event as a jsonb parameter", async () => {
    const { executor, service } = createService();

    await service.enqueueViaExecutor(executor, {
      topic: "note_status_changed",
      messageKey: "42",
      aggregateId: 42,
      payload: { noteId: 42, status: "APPROVED" },
    });

    expect(executor.update).toHaveBeenCalledTimes(1);
    const [sql, params] = (executor.update as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("INSERT INTO search_outbox");
    expect(sql).toContain("?::jsonb");
    expect(params).toEqual([
      "note_status_changed",
      "42",
      42,
      JSON.stringify({ noteId: 42, status: "APPROVED" }),
    ]);
  });

  // 测试点：broker 确认后才标 PUBLISHED，且只更新 PENDING 行（避免并发重复标记）。
  // 预置：取到一行 PENDING、deliver 成功；步骤：relayOnce；预期：published=1 且 SQL 带状态守卫。
  it("marks the row PUBLISHED only after the broker confirms delivery", async () => {
    const { executor, publisher, service } = createService();
    (executor.queryForList as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 7,
        topic: "note_created",
        message_key: "42",
        payload: { noteId: 42 },
        attempts: 0,
      },
    ]);

    const result = await service.relayOnce();

    expect(publisher.deliver).toHaveBeenCalledWith("note_created", "42", {
      noteId: 42,
    });
    expect(result).toEqual({
      published: 1,
      retried: 0,
      failed: 0,
    });
    const [sql, params] = (executor.update as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("SET status = 'PUBLISHED'");
    expect(sql).toContain("status = 'PENDING'");
    expect(params).toEqual([7]);
  });

  // 测试点：投递失败但未达上限时必须改期重试，绝不能被标成 PUBLISHED（否则事件丢失）。
  // 预置：一行 attempts=0、deliver 抛错、退避更新返回 PENDING；
  // 预期：retried=1，published_at 不写，last_error 记录失败原因。
  it("reschedules a failed delivery with backoff instead of marking it published", async () => {
    const { executor, publisher, service } = createService();
    (executor.queryForList as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 8,
        topic: "note_created",
        message_key: "42",
        payload: { noteId: 42 },
        attempts: 0,
      },
    ]);
    (publisher.deliver as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("broker down"),
    );
    (executor.queryForObject as ReturnType<typeof vi.fn>).mockResolvedValue(
      "PENDING",
    );

    const result = await service.relayOnce();

    expect(result).toEqual({
      published: 0,
      retried: 1,
      failed: 0,
    });
    // markFailed 走 UPDATE ... RETURNING，因此断言落在 queryForObject 上。
    const [sql, params] = (executor.queryForObject as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    // 改期而非发布：SQL 里不能出现 PUBLISHED 赋值。
    expect(sql).toContain("available_at = NOW()");
    expect(sql).not.toContain("status = 'PUBLISHED'");
    // 参数顺序：退避 interval 字面量、错误摘要、上限、行 id。
    expect(params[0]).toMatch(/^\d+ milliseconds$/);
    expect(params[1]).toContain("broker down");
    expect(params[2]).toBe(2);
    expect(params[3]).toBe(8);
  });

  // 测试点：达到 maxAttempts 后行必须置 FAILED 并计入 failed（人工处理队列）。
  // 预置：attempts=maxAttempts-1、deliver 抛错、UPDATE ... RETURNING 返回 FAILED；
  // 预期：failed=1、retried=0，且不再进入下一轮自动重试。
  it("parks the event as FAILED once maxAttempts is exhausted", async () => {
    const { executor, publisher, service } = createService();
    (executor.queryForList as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 9,
        topic: "note_created",
        message_key: "42",
        payload: { noteId: 42 },
        attempts: 1,
      },
    ]);
    (publisher.deliver as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("still down"),
    );
    (executor.queryForObject as ReturnType<typeof vi.fn>).mockResolvedValue(
      "FAILED",
    );

    const result = await service.relayOnce();

    expect(result).toEqual({
      published: 0,
      retried: 0,
      failed: 1,
    });
    const [sql] = (executor.queryForObject as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("RETURNING status");
  });

  // 测试点：单条失败不能拖累同批其它事件（否则一条毒丸会卡住整个索引队列）。
  // 预置：两行，第一行 deliver 抛错、第二行成功；预期：retried=1 且 published=1。
  it("keeps delivering the rest of the batch after one failure", async () => {
    const { executor, publisher, service } = createService();
    (executor.queryForList as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 10,
        topic: "note_created",
        message_key: "1",
        payload: { noteId: 1 },
        attempts: 0,
      },
      {
        id: 11,
        topic: "note_created",
        message_key: "2",
        payload: { noteId: 2 },
        attempts: 0,
      },
    ]);
    (publisher.deliver as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);
    (executor.queryForObject as ReturnType<typeof vi.fn>).mockResolvedValue(
      "PENDING",
    );

    const result = await service.relayOnce();

    expect(result).toEqual({
      published: 1,
      retried: 1,
      failed: 0,
    });
    expect(publisher.deliver).toHaveBeenCalledTimes(2);
  });
});
