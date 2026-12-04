import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import type { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";
import { ExposureLoggerService } from "./exposure-logger.service";

/**
 * 曝光落库测试：覆盖两条写入路径——
 * ① logPage 写 source='PAGE' 的候选曝光（返回页即写，尽力而为）；
 * ② logClientEvents 写 source='CLIENT' 的可视确认曝光（可见性门禁 + event_id 幂等）。
 */
describe("ExposureLoggerService", () => {
  /** 构造执行器与实验解析替身，并捕获 INSERT 语句与参数。 */
  function createLogger(options?: {
    updateError?: Error;
    updateRows?: number;
    visibleNoteIds?: number[];
  }) {
    const update = vi.fn(async (_sql: string, _params?: unknown[]) => {
      if (options?.updateError != null) throw options.updateError;
      return options?.updateRows ?? 2;
    });
    const queryForList = vi.fn(async (_sql: string, _params?: unknown[]) =>
      (options?.visibleNoteIds ?? [11, 12]).map((id) => ({ id })),
    );
    const executor = { update, queryForList } as unknown as SqlExecutor;
    const assignment = {
      resolve: vi.fn(async () => ({
        experiment: "exp_feed",
        bucket: "treat",
        overrides: new Map<string, number>(),
      })),
    } as unknown as ExperimentAssignmentService;
    return {
      service: new ExposureLoggerService(executor, assignment),
      update,
      queryForList,
    };
  }

  // 测试点：一页两条曝光必须写成两条 VALUES 绑定，并带上实验、桶位与策略号。
  // 预置：实验解析返回 exp_feed/treat；步骤：logPage(7, "session", [11, 12], 策略号)；
  // 预期：单条 INSERT 含 2 组占位符、参数按 (user, session, note, position, exp, bucket, policy) 排列。
  it("writesOneRowPerExposureWithExperimentAndBucket", async () => {
    const { service, update } = createLogger();

    const written = await service.logPage(
      7,
      "session",
      [11, 12],
      "two-tower-v1@1|coarse-v1+fine-v2",
    );

    expect(written).toBe(2);
    expect(update).toHaveBeenCalledTimes(1);
    const call = update.mock.calls[0];
    expect(String(call?.[0])).toContain("INSERT INTO feed_exposure");
    expect(call?.[1]).toEqual([
      7,
      "session",
      11,
      0,
      "exp_feed",
      "treat",
      "two-tower-v1@1|coarse-v1+fine-v2",
      7,
      "session",
      12,
      1,
      "exp_feed",
      "treat",
      "two-tower-v1@1|coarse-v1+fine-v2",
    ]);
  });

  // 测试点：页面级曝光必须显式标记 source='PAGE'，与客户端可视曝光区分开。
  // 预置：同上；步骤：logPage(7, "session", [11], 策略号)；
  // 预期：SQL 含 source 列与字面量 'PAGE'，且 'CLIENT' 不出现在页面路径。
  it("marksPageRowsAsCandidateExposures", async () => {
    const { service, update } = createLogger();

    await service.logPage(7, "session", [11], "two-tower-v1@1|coarse-v1+fine-v2");

    const sql = String(update.mock.calls[0]?.[0]);
    expect(sql).toContain("source");
    expect(sql).toContain("'PAGE'");
    expect(sql).toContain("policy_version");
    expect(sql).not.toContain("'CLIENT'");
  });

  // 测试点：匿名用户没有稳定分桶身份，不得写入曝光行。
  // 预置：userId=null；步骤：logPage(null, "session", [11], 策略号)；
  // 预期：返回 0 且未执行任何 SQL。
  it("skipsAnonymousExposures", async () => {
    const { service, update } = createLogger();

    await expect(
      service.logPage(null, "session", [11], "policy"),
    ).resolves.toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  // 测试点：写入失败必须被吞掉并返回 0，不能把异常抛给 Feed 主链路。
  // 预置：executor.update 抛错；步骤：logPage(7, "session", [11], 策略号)；
  // 预期：resolve 为 0，且不抛出。
  it("swallowsDatabaseErrorsSoFeedStaysAvailable", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service } = createLogger({ updateError: new Error("pg down") });

    await expect(
      service.logPage(7, "session", [11], "policy"),
    ).resolves.toBe(0);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[exposure]");
    warnSpy.mockRestore();
  });

  // 测试点：客户端可视曝光必须写 source='CLIENT' 且带 event_id 幂等键与策略号。
  // 预置：笔记 11/12 均可见，事件各一条，会话策略号为 two-tower-v1@1|coarse-v1+fine-v2；
  // 预期：单条 INSERT 含 ON CONFLICT (user_id, event_id) DO NOTHING、'CLIENT' 字面量，
  //       每行 10 个绑定参数（user/session/note/position/exp/bucket/policy/eventId/dwell/ratio）。
  it("writesClientRowsWithIdempotencyKey", async () => {
    const { service, update } = createLogger({ updateRows: 2 });

    const result = await service.logClientEvents(
      7,
      [
        {
          eventId: "sess-a:11",
          noteId: 11,
          sessionId: "sess-a",
          position: 0,
        },
        {
          eventId: "sess-a:12",
          noteId: 12,
          sessionId: "sess-a",
          position: 1,
          dwellMs: 1200,
          visibleRatio: 0.75,
        },
      ],
      new Map([["sess-a", "two-tower-v1@1|coarse-v1+fine-v2"]]),
    );

    expect(result).toEqual({ accepted: 2, duplicate: 0, rejected: 0 });
    const call = update.mock.calls[0];
    const sql = String(call?.[0]);
    expect(sql).toContain("INSERT INTO feed_exposure");
    expect(sql).toContain("'CLIENT'");
    expect(sql).toContain("policy_version");
    expect(sql).toContain("ON CONFLICT (user_id, event_id) DO NOTHING");
    expect(call?.[1]).toEqual([
      7,
      "sess-a",
      11,
      0,
      "exp_feed",
      "treat",
      "two-tower-v1@1|coarse-v1+fine-v2",
      "sess-a:11",
      0,
      null,
      7,
      "sess-a",
      12,
      1,
      "exp_feed",
      "treat",
      "two-tower-v1@1|coarse-v1+fine-v2",
      "sess-a:12",
      1200,
      0.75,
    ]);
  });

  // 测试点：同一批里不同会话各自使用自己会话的策略号，缺少映射的会话落空串。
  // 预置：sess-a 有策略号、sess-b 无；步骤：logClientEvents 两条；
  // 预期：参数中 sess-a 行带策略号，sess-b 行为空串（历史/过期会话的兼容值）。
  it("appliesPolicyVersionPerSessionAndDefaultsToEmpty", async () => {
    const { service, update } = createLogger({ updateRows: 2 });

    await service.logClientEvents(
      7,
      [
        { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
        { eventId: "sess-b:12", noteId: 12, sessionId: "sess-b", position: 0 },
      ],
      new Map([["sess-a", "sem-ngram-v1@1|coarse-v1+fine-v2"]]),
    );

    const params = (update.mock.calls[0]?.[1] ?? []) as unknown[];
    expect(params[6]).toBe("sem-ngram-v1@1|coarse-v1+fine-v2");
    expect(params[16]).toBe("");
  });

  // 测试点：不可见笔记（下架/待审/私密）的曝光不得落库，否则会变成错误负样本。
  // 预置：只有笔记 11 可见，事件同时上报 11 与 12；步骤：logClientEvents；
  // 预期：accepted=1、rejected=1，SQL 参数里不出现 noteId=12。
  it("rejectsExposuresOfInvisibleNotes", async () => {
    const { service, update } = createLogger({
      updateRows: 1,
      visibleNoteIds: [11],
    });

    const result = await service.logClientEvents(7, [
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
      { eventId: "sess-a:12", noteId: 12, sessionId: "sess-a", position: 1 },
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 0, rejected: 1 });
    expect(update.mock.calls[0]?.[1] ?? []).not.toContain(12);
  });

  // 测试点：同一批里重复的 eventId 只写一行，另一条计入 duplicate。
  // 预置：两条完全相同的事件；步骤：logClientEvents；
  // 预期：只写一次、参数只有一组，duplicate=1。
  it("dedupesDuplicatedEventsInsideOneBatch", async () => {
    const { service, update } = createLogger({ updateRows: 1 });

    const result = await service.logClientEvents(7, [
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 1, rejected: 0 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[1]).toHaveLength(10);
  });

  // 测试点：库里已有同一 (user, eventId) 时 ON CONFLICT 不新增行，差额计入 duplicate。
  // 预置：update 返回 1（两条里只插入一条）；步骤：logClientEvents 两条；
  // 预期：accepted=1、duplicate=1、rejected=0。
  it("countsConflictSkippedRowsAsDuplicates", async () => {
    const { service } = createLogger({ updateRows: 1, visibleNoteIds: [11, 12] });

    const result = await service.logClientEvents(7, [
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
      { eventId: "sess-a:12", noteId: 12, sessionId: "sess-a", position: 1 },
    ]);

    expect(result).toEqual({ accepted: 1, duplicate: 1, rejected: 0 });
  });

  // 测试点：字段非法（空 eventId / 非正 noteId）的事件在入库前被拒，且不查库。
  // 预置：一条空 eventId、一条 noteId=0；步骤：logClientEvents；
  // 预期：rejected=2，未执行任何 SQL。
  it("rejectsMalformedEventsBeforeTouchingDatabase", async () => {
    const { service, update, queryForList } = createLogger();

    const result = await service.logClientEvents(7, [
      { eventId: "   ", noteId: 11, sessionId: "sess-a", position: 0 },
      { eventId: "sess-a:12", noteId: 0, sessionId: "sess-a", position: 1 },
    ]);

    expect(result).toEqual({ accepted: 0, duplicate: 0, rejected: 2 });
    expect(queryForList).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  // 测试点：未登录时客户端上报不得落库。
  // 预置：userId=null；步骤：logClientEvents；
  // 预期：零计数且未执行任何 SQL。
  it("skipsAnonymousClientReports", async () => {
    const { service, update } = createLogger();

    const result = await service.logClientEvents(null, [
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
    ]);

    expect(result).toEqual({ accepted: 0, duplicate: 0, rejected: 0 });
    expect(update).not.toHaveBeenCalled();
  });

  // 测试点：客户端上报写库失败同样不反压客户端（曝光是旁路事实）。
  // 预置：update 抛错；步骤：logClientEvents 一条可见事件；
  // 预期：resolve 为零计数并输出 [exposure] 告警。
  it("swallowsDatabaseErrorsOnClientReports", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service } = createLogger({ updateError: new Error("pg down") });

    const result = await service.logClientEvents(7, [
      { eventId: "sess-a:11", noteId: 11, sessionId: "sess-a", position: 0 },
    ]);

    expect(result).toEqual({ accepted: 0, duplicate: 0, rejected: 0 });
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[exposure]");
    warnSpy.mockRestore();
  });
});
