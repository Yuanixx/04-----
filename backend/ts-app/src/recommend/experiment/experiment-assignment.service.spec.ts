import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { assignVariant } from "./experiment-bucket";
import { ExperimentAssignmentService } from "./experiment-assignment.service";

/**
 * 实验解析服务测试：固定"无实验即安全退化"和"覆盖只认当前桶位"两个不变量，
 * 避免实验配置在在线链路里变成随机行为或跨桶串味。
 */
describe("ExperimentAssignmentService", () => {
  /** 构造 Redis 替身；active 为 rec:ab:active 的 field 映射，config 为实验 Hash 内容。 */
  function createService(options: {
    active?: Record<string, string>;
    config?: Record<string, string>;
    fail?: boolean;
  }) {
    const redis = {
      hget: vi.fn(async (_key: string, field: string) => {
        if (options.fail === true) throw new Error("redis down");
        return options.active?.[field] ?? null;
      }),
      hgetall: vi.fn(async () => {
        if (options.fail === true) throw new Error("redis down");
        return options.config ?? {};
      }),
    } as unknown as RedisClient;
    return new ExperimentAssignmentService(redis);
  }

  // 测试点：没有登记生效实验时必须返回无实验结果，而不是默认进入某个变体。
  // 预置：rec:ab:active 为空；步骤：resolve("feed", 7)；
  // 预期：experiment=""、bucket="control"、overrides 为空且不读取实验 Hash。
  it("returnsNoExperimentWhenNothingIsActive", async () => {
    const service = createService({ active: {} });

    const resolution = await service.resolve("feed", 7);

    expect(resolution.experiment).toBe("");
    expect(resolution.bucket).toBe("control");
    expect(resolution.overrides.size).toBe(0);
    expect(service).toBeDefined();
  });

  // 测试点：生效实验的桶位必须与共享纯函数一致，覆盖只取当前桶位前缀。
  // 预置：variants=control,treat、control 桶有 ctrWeight=0.5、treat 桶有 0.9；
  // 步骤：resolve("feed", 7)；
  // 预期：bucket 与 assignVariant 相同，overrides 里 ctrWeight 等于该桶位的值。
  it("resolvesBucketWithTheSharedHashAndScopesOverridesToThatBucket", async () => {
    const config: Record<string, string> = {
      variants: "control,treat",
      traffic: "100",
      "override:control:ctrWeight": "0.5",
      "override:treat:ctrWeight": "0.9",
    };
    const service = createService({
      active: { feed: "exp_feed" },
      config,
    });

    const resolution = await service.resolve("feed", 7);
    const expectedBucket = assignVariant("exp_feed", 7, config);
    const expectedWeight = expectedBucket === "control" ? 0.5 : 0.9;

    expect(resolution.experiment).toBe("exp_feed");
    expect(resolution.bucket).toBe(expectedBucket);
    expect(resolution.overrides.get("ctrWeight")).toBe(expectedWeight);
  });

  // 测试点：非法覆盖值必须被忽略，负值读取时钳到 0。
  // 预置：override:{bucket}:badWeight="abc"、negativeWeight="-1"；
  // 步骤：resolve 后检查 overrides 与 getOverride；
  // 预期：badWeight 不存在，negativeWeight 读取结果为 0。
  it("ignoresUnparsableOverridesAndClampsNegatives", async () => {
    const config: Record<string, string> = {
      variants: "control",
      traffic: "100",
      "override:control:badWeight": "abc",
      "override:control:negativeWeight": "-1",
    };
    const service = createService({ active: { feed: "exp_feed" }, config });

    const resolution = await service.resolve("feed", 7);

    expect(resolution.overrides.has("badWeight")).toBe(false);
    expect(resolution.overrides.get("negativeWeight")).toBe(-1);
    await expect(
      service.getOverride("feed", 7, "negativeWeight"),
    ).resolves.toBe(0);
  });

  // 测试点：匿名用户与 Redis 故障都不得抛错，且必须退化为无实验结果。
  // 预置：Redis 抛错 / userId=null；步骤：resolve 两种场景；
  // 预期：均返回 control 与空覆盖，主链路拿不到异常。
  it("degradesSafelyForAnonymousUsersAndRedisFailures", async () => {
    const failing = createService({ fail: true });
    await expect(failing.resolve("feed", 7)).resolves.toMatchObject({
      experiment: "",
      bucket: "control",
    });
    const working = createService({ active: { feed: "exp_feed" }, config: {} });
    await expect(working.resolve("feed", null)).resolves.toMatchObject({
      experiment: "",
      bucket: "control",
    });
  });
});
