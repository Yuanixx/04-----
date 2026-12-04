import { describe, expect, it, vi } from "vitest";
import type { RecommendationConfigService } from "../config/recommendation-config.service";
import { RetrievalSpacesService } from "./retrieval-spaces.service";
import { SEMANTIC_SPACE, TWO_TOWER_SPACE } from "./retrieval-space";

/**
 * 空间选择的运维语义：默认双塔、允许切到语义空间、脏值回退并告警。
 * 这里不验证库里是否有数据——空空间由召回通道的降级链负责，不在此制造第二套判断。
 */
describe("RetrievalSpacesService", () => {
  // 测试点：配置缺失时使用双塔空间，且读取的是 recall/vectorSpaceId 这个固定键。
  it("defaultsToTwoTowerSpace", async () => {
    const getString = vi.fn(async () => TWO_TOWER_SPACE.id);
    const service = new RetrievalSpacesService({
      getString,
    } as unknown as RecommendationConfigService);

    await expect(service.vectorSpace()).resolves.toBe(TWO_TOWER_SPACE);
    expect(getString).toHaveBeenCalledWith(
      "recall",
      "vectorSpaceId",
      "two_tower",
    );
  });

  // 测试点：运营把配置切到 semantic 时立即读取语义空间，无需重启。
  it("honoursConfiguredSpace", async () => {
    const service = new RetrievalSpacesService({
      getString: vi.fn(async () => "semantic"),
    } as unknown as RecommendationConfigService);

    await expect(service.vectorSpace()).resolves.toBe(SEMANTIC_SPACE);
  });

  // 测试点：未知 id 必须回退默认空间并输出告警，绝不能返回 null 让召回静默归零。
  it("fallsBackWithWarningOnUnknownSpace", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const service = new RetrievalSpacesService({
      getString: vi.fn(async () => "bootstrap"),
    } as unknown as RecommendationConfigService);

    await expect(service.vectorSpace()).resolves.toBe(TWO_TOWER_SPACE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("bootstrap");
    warn.mockRestore();
  });
});
