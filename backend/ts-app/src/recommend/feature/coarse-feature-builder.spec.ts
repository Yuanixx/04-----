import { describe, expect, it } from "vitest";
import coarseV1 from "../feature-contracts/coarse-v1.json";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";
import {
  COARSE_CONTRACT_VERSION,
  COARSE_DIM,
  COARSE_FEATURE_NAMES,
} from "./feature-definition";
import type { CoarseFeatureInput } from "./coarse-feature-input";

/**
 * 【文件头五要素】
 * ① 被测对象：CoarseFeatureBuilder.build——把用户/笔记统计输入编码为
 *    50 维 float32 粗排特征向量（召回分、统计桶、贝叶斯平滑率、稳定哈希等）。
 * ② 测试体系位置：recommend 模块 feature-parity 核心证据，保证 TS 在线推理特征
 *    与 Java 离线训练特征逐维一致，是移植正确性的关键防线。
 * ③ mock 边界：无任何 mock；直接加载 coarse-v1.json 契约作为唯一事实来源，
 *    golden cases 覆盖全量输入（populated）与缺省输入（defaults）两类场景。
 * ④ 关键设计决策：期望值经 Math.fround 对齐 float32 精度再比较，
 *    避免 JS 双精度与 Java float 的表示差异造成假失败。
 * ⑤ 运行方式：npx vitest run src/recommend/feature/coarse-feature-builder.spec.ts。
 */
/**
 * 被测方法：CoarseFeatureBuilder.build（经契约 JSON 间接驱动）。
 * 验证合同点：①契约元数据与代码常量零漂移；②每个 golden case 的
 * 50 维输出逐值相等——任一维度顺序、公式或哈希变化都会在此暴露。
 */
describe("CoarseFeatureParityTest", () => {
  // 测试点：契约 JSON 的版本号/维度/50 个特征的名称与下标顺序应与代码常量完全一致。
  // 预置：加载 coarse-v1.json 与 feature-definition 常量；
  // 步骤：逐特征断言 index===数组位置、formula 非空，再比较名称序列；
  // 预期：全部吻合——特征顺序即向量语义，重排或改名都会让模型输入静默错位。
  it("definitionMatchesCanonicalNamesAndFormulas", () => {
    const contract = coarseV1 as CoarseContract;
    expect(contract.contract_version).toBe(COARSE_CONTRACT_VERSION);
    expect(contract.feature_dim).toBe(COARSE_DIM);

    const names: string[] = [];
    // 下标必须与数组位置严格相等：下游按位置切片消费向量，无名称可依。
    contract.features.forEach((feature, expectedIndex) => {
      expect(feature.index).toBe(expectedIndex);
      expect(feature.formula.trim()).not.toBe("");
      names.push(feature.name);
    });
    expect(names).toEqual(COARSE_FEATURE_NAMES);
  });

  // 测试点：每个 golden case 的完整 50 维输出应与契约期望逐值相等（跨语言最终防线）。
  // 预置：契约全部 golden_cases（snake_case 输入经 toCamelCase 复用）；
  // 步骤：构建特征并按 Math.fround 对齐 float32 后比较；
  // 预期：populated 用例锁定全量公式路径、defaults 锁定缺省回退路径，
  // 50 维逐值相等——归一化或稳定哈希的任何变化都会在此暴露。
  it("everyGoldenCaseMatchesAllFiftyValues", () => {
    const contract = coarseV1 as CoarseContract;
    for (const goldenCase of contract.golden_cases) {
      const actual = Array.from(
        CoarseFeatureBuilder.build(toCamelCase(goldenCase.input)),
      );
      // 期望值先按 float32 舍入再比较，模拟 Java float 语义，
      // 屏蔽 JS number 双精度尾数差异导致的假失败。
      const expectedFloat32 = goldenCase.expected.map((value) =>
        Math.fround(value),
      );
      expect(goldenCase.expected).toHaveLength(COARSE_DIM);
      expect(actual).toEqual(expectedFloat32);
    }
  });
});

/**
 * 契约 JSON 使用 snake_case，与 Java 测试中 Jackson SNAKE_CASE 策略的职责一致；
 * TS 侧 CoarseFeatureInput 为 camelCase，故逐键转换后复用同一份 golden 数据，
 * 保证两种语言测试消费的是完全相同的输入值。
 */
function toCamelCase(input: Record<string, unknown>): CoarseFeatureInput {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    out[toCamel(key)] = value;
  }
  return out as unknown as CoarseFeatureInput;
}

/** 单个 snake_case 键转 camelCase；仅处理小写字母前下划线，已覆盖契约全部字段命名。 */
function toCamel(snake: string): string {
  return snake.replace(/_([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  );
}

/** coarse-v1.json 的结构镜像：仅声明测试消费的字段，避免为测试引入完整 codegen 类型。 */
interface CoarseContract {
  contract_version: string;
  feature_dim: number;
  features: { index: number; name: string; formula: string }[];
  golden_cases: {
    name: string;
    input: Record<string, unknown>;
    expected: number[];
  }[];
}
