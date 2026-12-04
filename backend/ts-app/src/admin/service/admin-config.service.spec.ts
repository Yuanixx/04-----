import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import type { SqlExecutor } from "../../db/sql-executor";
import { AdminConfigService } from "./admin-config.service";

/**
 * 推荐配置写入的跨存储一致性测试。
 * 目标：PostgreSQL 历史写失败时，Redis 必须被补偿回变更前内容并输出 `[ALERT]` 告警；
 * 补偿自身失败时输出 `[ALERT][CRITICAL]`，且任何情况下都把原始错误抛给调用方。
 */
describe("AdminConfigService", () => {
  const CONFIG_KEY = "rec:config";

  /** 记录每次 eval 的脚本与参数，用于断言"补偿确实把旧内容写回 Redis"。 */
  interface EvalCall {
    script: string;
    key: string;
    args: string[];
  }

  /** 组装 Redis/SqlExecutor 替身；previous 即"变更前"的 Redis Hash 内容。 */
  function createHarness(options: {
    previous?: Record<string, string>;
    updateError?: Error;
    replaceError?: Error;
  }) {
    const evalCalls: EvalCall[] = [];
    let replaceCount = 0;
    const redis = {
      hgetall: vi.fn(async () => ({ ...(options.previous ?? {}) })),
      del: vi.fn(async () => 1),
      eval: vi.fn(
        async (script: string, _numKeys: number, key: string, ...args: string[]) => {
          evalCalls.push({ script, key, args });
          // 替换脚本包含 HSET；版本分配脚本只做 GET/SET，用此区分两条路径。
          if (script.includes("HSET")) {
            replaceCount += 1;
            if (options.replaceError != null && replaceCount > 1) {
              throw options.replaceError;
            }
            return 1;
          }
          return 7;
        },
      ),
    } as unknown as RedisClient;
    const update = vi.fn(async () => {
      if (options.updateError != null) throw options.updateError;
      return 1;
    });
    const queryForList = vi.fn(async () => [] as string[]);
    const executor = {
      update,
      queryForObject: vi.fn(async () => 0),
      queryForList,
      queryForMap: vi.fn(async () => null),
      transaction: vi.fn(),
    } as unknown as SqlExecutor;
    return {
      service: new AdminConfigService(redis, executor),
      redis: redis as unknown as {
        hgetall: ReturnType<typeof vi.fn>;
        del: ReturnType<typeof vi.fn>;
      },
      update,
      queryForList,
      evalCalls,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 测试点：历史写成功时不应触发任何补偿或告警。
  // 预置：update 正常返回；步骤：updateConfig({recall:{k:1}})；
  // 预期：insert 被调用一次、未调用 del、无 [ALERT] 输出。
  it("writesRedisThenHistoryWithoutCompensationOnSuccess", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, redis, update } = createHarness({ previous: {} });

    await service.updateConfig({ recall: { k: 1 } });

    expect(update).toHaveBeenCalledTimes(1);
    expect(redis.del).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // 测试点：历史写失败且变更前有配置时，Redis 必须恢复为旧内容并输出 [ALERT]。
  // 预置：previous={recall:"{\"k\":1}"}、update 抛错；
  // 步骤：updateConfig({recall:{k:2}})；预期：最后一次替换脚本把旧内容写回、
  // 告警含 "[ALERT] config update history write failed"，且原始错误向上抛出。
  it("restoresPreviousRedisContentWhenHistoryWriteFails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, evalCalls } = createHarness({
      previous: { recall: '{"k":1}' },
      updateError: new Error("pg down"),
    });

    await expect(service.updateConfig({ recall: { k: 2 } })).rejects.toThrow(
      "pg down",
    );

    const replaceCalls = evalCalls.filter((call) => call.script.includes("HSET"));
    // 第一次替换写入新配置，第二次替换是补偿，参数必须等于变更前内容。
    expect(replaceCalls).toHaveLength(2);
    expect(replaceCalls[1]?.args).toEqual(["recall", '{"k":1}']);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "[ALERT] config update history write failed",
    );
  });

  // 测试点：变更前 Redis 为空时，补偿是删除本次写入的 Hash，让读方回退内置默认值。
  // 预置：previous={}、update 抛错；步骤：updateConfig；
  // 预期：del(rec:config) 被调用一次。
  it("deletesTheHashWhenCompensatingAnEmptyPreviousState", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, redis } = createHarness({
      previous: {},
      updateError: new Error("pg down"),
    });

    await expect(service.updateConfig({ recall: { k: 2 } })).rejects.toThrow(
      "pg down",
    );

    expect(redis.del).toHaveBeenCalledWith(CONFIG_KEY);
  });

  // 测试点：补偿自身失败属于数据不一致，必须用 [ALERT][CRITICAL] 告警。
  // 预置：previous 非空、update 抛错、第二次替换脚本也抛错；
  // 步骤：updateConfig；预期：告警前缀为 [ALERT][CRITICAL]，原始错误仍向上抛出。
  it("escalatesToCriticalWhenCompensationFails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service } = createHarness({
      previous: { recall: '{"k":1}' },
      updateError: new Error("pg down"),
      replaceError: new Error("redis down"),
    });

    await expect(service.updateConfig({ recall: { k: 2 } })).rejects.toThrow(
      "pg down",
    );

    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("[ALERT][CRITICAL]");
  });

  // 测试点：回滚路径共用同一补偿语义，历史写失败时也要恢复回滚前内容。
  // 预置：历史快照可读、update 抛错；步骤：rollbackConfig(3)；
  // 预期：原始错误上抛且告警标注 operation=rollback。
  it("appliesTheSameCompensationOnRollbackFailure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, queryForList } = createHarness({
      previous: { recall: '{"k":1}' },
      updateError: new Error("pg down"),
    });
    // 回滚读取目标版本快照：queryForList 返回一行 JSON 文本。
    queryForList.mockResolvedValueOnce(['{"rerank":{"mmrLambda":0.4}}']);

    await expect(service.rollbackConfig(3)).rejects.toThrow("pg down");

    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "[ALERT] config rollback history write failed",
    );
  });
});
