import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { RecommendationConfigService } from "./recommendation-config.service";

/**
 * 推荐运行时配置读取器的单元测试。通过模拟 Redis Hash 验证 JSON 与历史 Java Map 文本
 * 的兼容解析，以及坏配置回退默认值的边界，防止配置中心格式迁移破坏在线召回和排序参数。
 */
describe("RecommendationConfigServiceTest", () => {
  /** 注入 hget 恒返指定 section 原文的 Redis stub；get 暴露出去供调用次数断言。 */
  function createService(
    sectionValue: string | null,
    get: ReturnType<typeof vi.fn> = vi.fn(),
  ): {
    service: RecommendationConfigService;
    get: ReturnType<typeof vi.fn>;
  } {
    const redis = {
      hget: get.mockResolvedValue(sectionValue),
    } as unknown as RedisClient;
    const service = new RecommendationConfigService(redis);
    return { service, get };
  }

  // 测试点：标准 JSON section 应支持数值/布尔/ID 列表三类类型化读取。
  // 预置：含 ctrWeight/enabled/operationPins（字符串"13"混入）的 JSON；
  // 步骤：分别以三种访问器读取并检查 Redis 调用次数；
  // 预期：0.35/true/[12,13]（字符串转数字）、三次读取只打一次 Redis
  // （section 级进程内缓存生效）。
  it("readsTypedJsonSections", async () => {
    const { service, get } = createService(
      '{"ctrWeight":0.35,"enabled":true,"operationPins":[12,"13"]}',
    );

    await expect(service.getDouble("ranking", "ctrWeight", 0.2)).resolves.toBe(
      0.35,
    );
    await expect(service.getBoolean("ranking", "enabled", false)).resolves.toBe(
      true,
    );
    await expect(
      service.getLongList("ranking", "operationPins"),
    ).resolves.toEqual([12, 13]);
    // 三次读取只打一次 Redis：section 级进程内缓存生效。
    expect(get).toHaveBeenCalledTimes(1);
  });

  // 测试点：历史 Java Map 文本 {k=v} 仍应可解析，非法数值必须回退默认值。
  // 预置："{hotWeight=0.7, maxCandidates=bad}"；步骤：getDouble/getInt；
  // 预期：hotWeight=0.7 正常解析、maxCandidates 回退默认 50 而非抛错
  // （配置中心格式迁移不破坏在线参数）。
  it("supportsLegacyJavaMapAndFallsBackForInvalidNumbers", async () => {
    const { service } = createService("{hotWeight=0.7, maxCandidates=bad}");

    await expect(service.getDouble("recall", "hotWeight", 1.0)).resolves.toBe(
      0.7,
    );
    await expect(service.getInt("recall", "maxCandidates", 50)).resolves.toBe(
      50,
    );
  });

  // 测试点：NaN/Infinity 等非有限数值应回退默认值，防止污染排序公式。
  // 预置：Java Map 文本含 NaN 与 Infinity；步骤：两次 getDouble；
  // 预期：分别回退默认 0.8/0.6——它们是合法 JSON 数值但属非法业务配置。
  it("fallsBackForNonFiniteDoubles", async () => {
    const { service } = createService("{hotWeight=NaN, vectorWeight=Infinity}");

    await expect(service.getDouble("recall", "hotWeight", 0.8)).resolves.toBe(
      0.8,
    );
    await expect(
      service.getDouble("recall", "vectorWeight", 0.6),
    ).resolves.toBe(0.6);
  });

  // 测试点：section 缓存应在 TTL 内复用，invalidate 后下一次读取重新拉取。
  // 预置：固定 JSON section；步骤：连续读三次 → invalidate → 再读一次；
  // 预期：前三次只打一次 Redis、失效后再读触发第二次加载（5 秒 TTL 缓存语义）。
  it("cachesSectionForFiveSeconds", async () => {
    const { service, get } = createService('{"ctrWeight":0.35}');

    await service.getDouble("ranking", "ctrWeight", 0.2);
    await service.getDouble("ranking", "ctrWeight", 0.2);
    await service.getDouble("ranking", "ctrWeight", 0.2);
    expect(get).toHaveBeenCalledTimes(1);

    service.invalidate();
    await service.getDouble("ranking", "ctrWeight", 0.2);
    expect(get).toHaveBeenCalledTimes(2);
  });

  // 测试点：Redis 连接故障应视为空配置，所有访问器走默认值。
  // 预置：hget 首次调用拒绝（"connection lost"）；步骤：getDouble/getInt；
  // 预期：分别返回默认 1.0/50——配置中心抖动不致在线不可用。
  it("fallsBackToEmptySectionWhenRedisThrows", async () => {
    const { service, get } = createService(null);
    get.mockRejectedValueOnce(new Error("connection lost"));

    await expect(service.getDouble("recall", "hotWeight", 1.0)).resolves.toBe(
      1.0,
    );
    await expect(service.getInt("recall", "maxCandidates", 50)).resolves.toBe(
      50,
    );
  });
});
