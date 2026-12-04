import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import type { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";
import { ExposureLoggerService } from "./exposure-logger.service";

/**
 * 曝光落库测试：验证一行一曝光的位置与实验字段、匿名短路，
 * 以及"埋点失败绝不拖垮 Feed"的尽力而为语义。
 */
describe("ExposureLoggerService", () => {
  /** 构造执行器与实验解析替身，并捕获 INSERT 语句与参数。 */
  function createLogger(options?: { updateError?: Error }) {
    const update = vi.fn(async (_sql: string, _params?: unknown[]) => {
      if (options?.updateError != null) throw options.updateError;
      return 2;
    });
    const executor = { update } as unknown as SqlExecutor;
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
    };
  }

  // 测试点：一页两条曝光必须写成两条 VALUES 绑定，并带上实验与桶位。
  // 预置：实验解析返回 exp_feed/treat；步骤：logPage(7, "session", [11, 12])；
  // 预期：单条 INSERT 含 2 组占位符、参数按 (user, session, note, position, exp, bucket) 排列。
  it("writesOneRowPerExposureWithExperimentAndBucket", async () => {
    const { service, update } = createLogger();

    const written = await service.logPage(7, "session", [11, 12]);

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
      7,
      "session",
      12,
      1,
      "exp_feed",
      "treat",
    ]);
  });

  // 测试点：匿名用户没有稳定分桶身份，不得写入曝光行。
  // 预置：userId=null；步骤：logPage(null, "session", [11])；
  // 预期：返回 0 且未执行任何 SQL。
  it("skipsAnonymousExposures", async () => {
    const { service, update } = createLogger();

    await expect(service.logPage(null, "session", [11])).resolves.toBe(0);
    expect(update).not.toHaveBeenCalled();
  });

  // 测试点：写入失败必须被吞掉并返回 0，不能把异常抛给 Feed 主链路。
  // 预置：executor.update 抛错；步骤：logPage(7, "session", [11])；
  // 预期：resolve 为 0，且不抛出。
  it("swallowsDatabaseErrorsSoFeedStaysAvailable", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service } = createLogger({ updateError: new Error("pg down") });

    await expect(service.logPage(7, "session", [11])).resolves.toBe(0);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[exposure]");
    warnSpy.mockRestore();
  });
});
