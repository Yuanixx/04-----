import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { AdminExperimentService } from "./admin-experiment.service";

function createService(config: Record<string, string>): {
  service: AdminExperimentService;
  redis: { hgetall: ReturnType<typeof vi.fn> };
} {
  const redis = {
    hgetall: vi.fn(async () => config),
    sadd: vi.fn(async () => 1),
  } as unknown as RedisClient;
  return {
    service: new AdminExperimentService(redis),
    redis: redis as unknown as { hgetall: ReturnType<typeof vi.fn> },
  };
}

describe("AdminExperimentService", () => {
  // 测试点：assignExperiment 在 traffic 缺失时应按 100% 流量分桶且同用户结果稳定。
  // 预置：仅 variants="control,treat" 的配置；步骤：同一用户连续分配两次；
  // 预期：结果落在两个变体之一、两次一致——缺失 traffic 视为 100%，
  // hash 永远进不了 control 门。
  it("falls back to default traffic when traffic is missing", async () => {
    const { service } = createService({ variants: "control,treat" });

    const first = await service.assignExperiment("exp_test", 123);
    const second = await service.assignExperiment("exp_test", 123);

    // 缺失 traffic 视为 100%，hash 永远进不了 control 门，稳定落入变体分桶。
    expect(["control", "treat"]).toContain(first);
    expect(first).toBe(second);
  });

  // 测试点：assignExperiment 在 traffic 非数字时应兜底为 100% 正常分桶。
  // 预置：traffic="abc"（Number() 结果为 NaN）；步骤：分配一次；
  // 预期：结果落在合法变体——若 NaN 未兜底，hash >= NaN 恒为假会跳过 control 门。
  it("falls back to default traffic when traffic is not a number", async () => {
    const { service } = createService({
      variants: "control,treat",
      traffic: "abc",
    });

    // 非数字 traffic 的 Number() 结果是 NaN，必须兜底为 100，否则 hash >= NaN 恒为假会跳过 control 门。
    const result = await service.assignExperiment("exp_test", 123);
    expect(["control", "treat"]).toContain(result);
  });

  // 测试点：assignExperiment 在 traffic=0 时应把全部用户送入首个变体。
  // 预置：traffic="0"；步骤：分配一次；
  // 预期：恒为 "control"（hash >= 0 恒成立，无人进入实验流量）。
  it("sends everyone to the first variant when traffic is zero", async () => {
    const { service } = createService({
      variants: "control,treat",
      traffic: "0",
    });

    // 0 流量时 hash >= 0 恒成立，全部走首个 control 变体。
    await expect(service.assignExperiment("exp_test", 123)).resolves.toBe(
      "control",
    );
  });

  // 测试点：assignExperiment 对未注册实验应返回安全默认 "control"。
  // 预置：空配置（无 variants）；步骤：以未知实验名分配；
  // 预期：resolve 为 "control"——缺失配置不得抛错或产生随机分桶。
  it("returns control for an unknown experiment", async () => {
    const { service } = createService({});
    await expect(service.assignExperiment("missing_exp", 1)).resolves.toBe(
      "control",
    );
  });
});
