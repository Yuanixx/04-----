import { describe, expect, it, vi } from "vitest";
import type { RecommendationConfigService } from "../config/recommendation-config.service";
import {
  SEMANTIC_SPACE,
  TWO_TOWER_SPACE,
  type RetrievalSpace,
} from "../retrieval/retrieval-space";
import type { RetrievalSpacesService } from "../retrieval/retrieval-spaces.service";
import {
  composePolicyVersion,
  DEFAULT_RANKING_POLICY_VERSION,
  MAX_POLICY_VERSION_LENGTH,
  POLICY_VERSION_SEPARATOR,
  RecommendationPolicyService,
} from "./recommendation-policy.service";

/**
 * 策略号测试：锁定「空间身份 + 排序契约」的拼装格式与配置回退。
 *
 * 策略号会写进 `feed_exposure.policy_version` 并作为离线分组的唯一键，
 * 因此格式、长度上限与非法配置行为都必须由测试固定，不能靠运行时观察。
 */
describe("RecommendationPolicyService", () => {
  /** 构造配置/空间两个替身；默认双塔空间 + 契约默认后缀。 */
  function createPolicy(options?: {
    space?: RetrievalSpace;
    rankingPolicy?: string;
  }) {
    const runtimeConfig = {
      getString: vi.fn(
        async (_section: string, _key: string, defaultValue: string) =>
          options?.rankingPolicy ?? defaultValue,
      ),
    } as unknown as RecommendationConfigService;
    const retrievalSpaces = {
      vectorSpace: vi.fn(async () => options?.space ?? TWO_TOWER_SPACE),
    } as unknown as RetrievalSpacesService;
    return new RecommendationPolicyService(runtimeConfig, retrievalSpaces);
  }

  // 测试点：默认策略号必须同时带上召回空间与两条特征契约，且长度可写入 VARCHAR(64)。
  // 预置：双塔空间 + 未配置 ranking.policyVersion；
  // 预期：two-tower-v1@1|coarse-v1+fine-v2，且不超过列宽上限。
  it("composesSpaceIdentityAndDefaultContractVersions", async () => {
    const policy = createPolicy();

    const version = await policy.current();

    expect(version).toBe(
      composePolicyVersion("two-tower-v1@1", DEFAULT_RANKING_POLICY_VERSION),
    );
    expect(version).toBe("two-tower-v1@1|coarse-v1+fine-v2");
    expect(version.length).toBeLessThanOrEqual(MAX_POLICY_VERSION_LENGTH);
  });

  // 测试点：运营切换召回空间并覆盖排序策略时，策略号两段都要跟着变。
  // 预置：语义空间 + ranking.policyVersion=coarse-v1+fine-v3；
  // 预期：sem-ngram-v1@1|coarse-v1+fine-v3。
  it("reflectsConfiguredSpaceAndRankingPolicy", async () => {
    const policy = createPolicy({
      space: SEMANTIC_SPACE,
      rankingPolicy: "coarse-v1+fine-v3",
    });

    await expect(policy.current()).resolves.toBe(
      "sem-ngram-v1@1|coarse-v1+fine-v3",
    );
  });

  // 测试点：非法后缀（空白/超长/含分隔符）不得进入策略号，必须回退契约默认值并告警。
  // 预置：三个非法值；步骤：逐个构造并读取；预期：均为默认后缀 + [policy] 告警。
  it("fallsBackToDefaultWhenConfiguredPolicyIsInvalid", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const invalidValues = [
      "coarse v1+fine v2",
      "x".repeat(33),
      "coarse-v1|fine-v2",
    ];

    for (const value of invalidValues) {
      const policy = createPolicy({ rankingPolicy: value });
      await expect(policy.current()).resolves.toBe(
        "two-tower-v1@1|" + DEFAULT_RANKING_POLICY_VERSION,
      );
    }

    expect(warnSpy).toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[policy]");
    warnSpy.mockRestore();
  });

  // 测试点：拼装函数是纯函数，分隔符唯一且不引入空白，保证按 | 拆两段可复原。
  // 预置：任意两段；步骤：拼装并拆分；
  // 预期：拆分结果与入参逐字一致。
  it("keepsTheComposedFormatSplittable", () => {
    const composed = composePolicyVersion("two-tower-v1@1", "coarse-v1+fine-v2");

    expect(composed.split(POLICY_VERSION_SEPARATOR)).toEqual([
      "two-tower-v1@1",
      "coarse-v1+fine-v2",
    ]);
    expect(composed).not.toMatch(/\s/);
  });
});
