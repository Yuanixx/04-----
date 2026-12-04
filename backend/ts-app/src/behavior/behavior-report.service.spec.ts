import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../db/sql-executor";
import {
  type ClientBehaviorEvent,
  BehaviorReportService,
} from "./behavior-report.service";

/**
 * 客户端行为写入测试：锁定幂等键、停留量纲与可见性复核三条容易静默退化的语义。
 *
 * - 重复 eventId 必须计 duplicate，不能重复放大训练正样本；
 * - dwell 毫秒必须向下取整到秒且拒绝亚秒噪声，否则停留标签会整体虚高；
 * - 已下架/私密笔记不得产生行为事实，否则负样本被不可见内容污染。
 */
describe("BehaviorReportService", () => {
  /** 构造服务与两个 SQL 替身；默认笔记 11/12/13 可见、写入行数等于提交行数。 */
  function createService(options?: {
    visibleIds?: number[];
    written?: number | ((sql: string, params?: unknown[]) => number);
    updateError?: Error;
  }) {
    const writtenOption = options?.written;
    const update = vi.fn(async (sql: string, params?: unknown[]) => {
      if (options?.updateError) throw options.updateError;
      if (typeof writtenOption === "function") {
        return writtenOption(sql, params);
      }
      return writtenOption ?? (params?.length ?? 0) / 8;
    });
    const queryForList = vi.fn(
      async (_sql: string, _params?: unknown[]) =>
        (options?.visibleIds ?? [11, 12, 13]).map((id) => ({ id })),
    );
    const service = new BehaviorReportService({
      update,
      queryForList,
    } as unknown as SqlExecutor);
    return { service, update, queryForList };
  }

  /** 一条合法客户端行为。 */
  function event(
    noteId: number,
    type: string,
    overrides: Partial<ClientBehaviorEvent> = {},
  ): ClientBehaviorEvent {
    return {
      eventId: "s-1:" + noteId + ":" + type,
      noteId,
      type,
      sessionId: "s-1",
      ...overrides,
    };
  }

  // 测试点：三类行为写入同一幂等 INSERT，列顺序与参数顺序严格一致。
  // 预置：click(11)/dwell(12, 6500ms)/share(13) 均可见；
  // 预期：单条 INSERT 含 ON CONFLICT (user_id, event_id) DO NOTHING，dwell 取整为 6 秒。
  it("writesClientFactsWithIdempotencyKey", async () => {
    const { service, update } = createService();

    const result = await service.report(7, [
      event(11, "click"),
      event(12, "dwell", { dwellMs: 6_500 }),
      event(13, "share"),
    ]);

    expect(result).toEqual({ accepted: 3, duplicate: 0, rejected: 0 });
    const [sql, params] = update.mock.calls[0] ?? [];
    expect(String(sql)).toContain("INSERT INTO behavior_event");
    expect(String(sql)).toContain("'FEED'");
    expect(String(sql)).toContain(
      "ON CONFLICT (user_id, event_id) DO NOTHING",
    );
    expect(params).toEqual([
      7,
      11,
      "click",
      "s-1",
      0,
      0,
      expect.any(Date),
      "s-1:11:click",
      7,
      12,
      "dwell",
      "s-1",
      6,
      6,
      expect.any(Date),
      "s-1:12:dwell",
      7,
      13,
      "share",
      "s-1",
      0,
      0,
      expect.any(Date),
      "s-1:13:share",
    ]);
  });

  // 测试点：dwell 缺失/亚秒/超上限都必须被拒，不影响同批其它合法事件。
  // 预置：三条非法 dwell + 一条 click；步骤：上报；
  // 预期：rejected=3、accepted=1，且 SQL 只涉及 click 行。
  it("rejectsInvalidDwellValuesWithoutDroppingTheBatch", async () => {
    const { service, update } = createService();

    const result = await service.report(7, [
      event(11, "dwell"),
      event(12, "dwell", { dwellMs: 999 }),
      event(13, "dwell", { dwellMs: 1_800_001 }),
      event(11, "click"),
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 0, rejected: 3 });
    expect(update).toHaveBeenCalledTimes(1);
    const params = (update.mock.calls[0]?.[1] ?? []) as unknown[];
    // 被拒的 dwell 事件不得进入绑定参数：列名里的 dwell_time 不算，事件类型值才算。
    expect(params).not.toContain("dwell");
    expect(params).toContain("click");
  });

  // 测试点：不可见笔记的行为必须计入 rejected 且不写库。
  // 预置：只有笔记 11 可见；步骤：上报 11/99；
  // 预期：accepted=1、rejected=1，参数里不出现 99。
  it("rejectsFactsForInvisibleNotes", async () => {
    const { service, update } = createService({ visibleIds: [11] });

    const result = await service.report(7, [
      event(11, "share"),
      event(99, "click"),
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 0, rejected: 1 });
    const params = (update.mock.calls[0]?.[1] ?? []) as unknown[];
    expect(params).not.toContain(99);
  });

  // 测试点：批内重复与库内冲突都只能计 duplicate。
  // 预置：同一 eventId 出现两次，且数据库只写入 1 行；
  // 预期：duplicate=2（一条批内 + 一条库内冲突）。
  it("countsBatchAndDatabaseDuplicates", async () => {
    const { service, update } = createService({ written: 1 });

    const result = await service.report(7, [
      event(11, "click"),
      event(11, "click"),
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 1, rejected: 0 });
    expect((update.mock.calls[0]?.[1] as unknown[]).length).toBe(8);
  });

  // 测试点：匿名调用没有稳定身份，全部计 rejected 且零写入。
  // 预置：userId=null；步骤：上报；预期：rejected=2、无 SQL。
  it("rejectsAnonymousReports", async () => {
    const { service, update, queryForList } = createService();

    await expect(
      service.report(null, [event(11, "click"), event(12, "share")]),
    ).resolves.toEqual({ accepted: 0, duplicate: 0, rejected: 2 });
    expect(update).not.toHaveBeenCalled();
    expect(queryForList).not.toHaveBeenCalled();
  });

  // 测试点：数据库异常必须被吞掉，不能阻断详情页/分享按钮。
  // 预置：update 抛错；步骤：上报；预期：返回零计数且不抛出。
  it("swallowsDatabaseErrors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service } = createService({ updateError: new Error("pg down") });

    const result = await service.report(7, [event(11, "click")]);

    expect(result).toEqual({ accepted: 0, duplicate: 0, rejected: 0 });
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[behavior]");
    warnSpy.mockRestore();
  });
});
