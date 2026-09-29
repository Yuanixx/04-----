import { describe, expect, it } from "vitest";
import { RerankService } from "./rerank.service";

/** 新鲜度半衰期纯函数测试（对应 Java RerankFreshnessTest）。 */
describe("RerankFreshnessTest", () => {
  // 测试点：freshnessWeight 应实现真数学半衰期 weight=0.5^(age/halfLife)。
  // 预置：halfLife=24 与 age=0/24/48 三组输入；步骤：逐一计算；
  // 预期：0h→1.0、24h→0.5、48h→0.25（幂运算浮点误差用 toBeCloseTo 容忍）。
  it("configuredValueIsARealHalfLife", () => {
    // 刚发布无衰减，权重恒为 1。
    expect(RerankService.freshnessWeight(0, 24)).toBe(1.0);
    // 幂运算存在浮点误差，用 toBeCloseTo 容忍近似相等。
    expect(RerankService.freshnessWeight(24, 24)).toBeCloseTo(0.5);
    expect(RerankService.freshnessWeight(48, 24)).toBeCloseTo(0.25);
  });
});
