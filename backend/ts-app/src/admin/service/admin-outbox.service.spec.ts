import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import { AdminOutboxService } from "./admin-outbox.service";

/**
 * outbox 运维面的契约：统计口径准确、重投只允许动 FAILED 行、批量上限受控。
 * 这些决定了 relay 停放后能不能安全恢复，而不至于把已成功的事件重新塞回队列。
 */
describe("AdminOutboxService", () => {
  /** 构造带 mock 执行器的服务。 */
  function createService() {
    const executor = {
      queryForObject: vi.fn(),
      queryForList: vi.fn(),
      queryForMap: vi.fn(),
      update: vi.fn().mockResolvedValue(0),
      transaction: vi.fn(),
    } as unknown as SqlExecutor;
    return { executor, service: new AdminOutboxService(executor) };
  }

  // 测试点：三态计数必须按 status 分组汇总，缺失状态补 0；最近失败单独取 20 条。
  // 预置：分组查询返回 PENDING=3/PUBLISHED=7；失败明细返回 1 条；
  // 预期：failed=0（没有该状态行）、recentFailures 原样透出。
  it("aggregates status counts and exposes recent failures", async () => {
    const { executor, service } = createService();
    (executor.queryForList as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([
        { status: "PENDING", total: 3 },
        { status: "PUBLISHED", total: 7 },
      ])
      .mockResolvedValueOnce([{ id: 9, topic: "note_created" }]);

    const stats = await service.getStats();

    expect(stats.pending).toBe(3);
    expect(stats.published).toBe(7);
    expect(stats.failed).toBe(0);
    expect(stats.recentFailures).toEqual([{ id: 9, topic: "note_created" }]);
    const [sql] = (executor.queryForList as ReturnType<typeof vi.fn>).mock
      .calls[1] as [string, unknown[]];
    expect(sql).toContain("WHERE status = 'FAILED'");
    expect(sql).toContain("LIMIT 20");
  });

  // 测试点：单条重投必须带 status='FAILED' 守卫，避免把已成功的事件拉回队列。
  // 预置：update 返回 1；步骤：retry(9)；预期：SQL 含 FAILED 守卫且参数为 id。
  it("retries only rows that are currently FAILED", async () => {
    const { executor, service } = createService();
    (executor.update as ReturnType<typeof vi.fn>).mockResolvedValue(1);

    const affected = await service.retry(9);

    expect(affected).toBe(1);
    const [sql, params] = (executor.update as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'PENDING'");
    expect(sql).toContain("attempts = 0");
    expect(sql).toContain("status = 'FAILED'");
    expect(params).toEqual([9]);
  });

  // 测试点：目标不存在或不是 FAILED 时返回 0，调用方据此报 404 而不是假装成功。
  it("returns zero when the row is not retryable", async () => {
    const { executor, service } = createService();
    (executor.update as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await expect(service.retry(404)).resolves.toBe(0);
  });

  // 测试点：批量重投默认取最早 100 条（id 升序），且只动 FAILED。
  // 预置：update 返回 12；步骤：retryFailed()；预期：SQL 含子查询与 LIMIT，参数为 100。
  it("batch retries the oldest failed events with a bounded limit", async () => {
    const { executor, service } = createService();
    (executor.update as ReturnType<typeof vi.fn>).mockResolvedValue(12);

    const affected = await service.retryFailed();

    expect(affected).toBe(12);
    const [sql, params] = (executor.update as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("SELECT id FROM search_outbox WHERE status = 'FAILED'");
    expect(sql).toContain("ORDER BY id LIMIT ?");
    expect(params).toEqual([100]);
  });

  // 测试点：清理只删「已投递且超保留期」的行，PENDING/FAILED 一行都不能动。
  // 预置：update 返回 42；步骤：purgePublished()；预期：SQL 带 status='PUBLISHED'
  // 与保留期条件，参数为默认 7 天。
  it("purges only published events older than the retention window", async () => {
    const { executor, service } = createService();
    (executor.update as ReturnType<typeof vi.fn>).mockResolvedValue(42);

    const deleted = await service.purgePublished();

    expect(deleted).toBe(42);
    const [sql, params] = (executor.update as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, unknown[]];
    expect(sql).toContain("DELETE FROM search_outbox");
    expect(sql).toContain("status = 'PUBLISHED'");
    expect(sql).toContain("published_at < NOW()");
    // FAILED 是排障证据、PENDING 还在等投递，SQL 里都不应出现。
    expect(sql).not.toContain("'FAILED'");
    expect(params).toEqual(["7 days"]);
  });

  // 测试点：保留期必须为正整数，否则 0/负数会把还没到期的行也删掉。
  it("rejects a non-positive retention window", async () => {
    const { executor, service } = createService();

    await expect(service.purgePublished(0)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(service.purgePublished(-3)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(executor.update).not.toHaveBeenCalled();
  });

  // 测试点：非法 limit 必须在发 SQL 前被拒绝（0/负数会让 LIMIT 语义失控）。
  it("rejects a non-positive limit before touching the database", async () => {
    const { executor, service } = createService();

    await expect(service.retryFailed(0)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(service.retryFailed(-5)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(executor.update).not.toHaveBeenCalled();
  });
});
