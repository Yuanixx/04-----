import { describe, expect, it } from "vitest";
import fineHashV1 from "../feature-contracts/fine-hash-v1.json";
import { FineFeatureBuilder } from "./fine-feature-builder";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";
import {
  COARSE_CONTRACT_VERSION,
  COARSE_DIM,
  COARSE_FEATURE_NAMES,
  FINE_CONTRACT_VERSION,
  FINE_DIM,
  FINE_FEATURE_NAMES,
} from "./feature-definition";

/**
 * {@code fine-hash-v1} 500 维精排输入的契约一致性测试。重点验证前 50 维粗排前缀不变，
 * 后 450 维身份交叉哈希跨语言可复现，避免在线特征与模型训练 schema 错位。
 */
describe("FineFeatureParityTest", () => {
  // 测试点：契约 JSON 的版本链/维度/扩展起点/区间命名应与代码常量逐一吻合。
  // 预置：读取 fine-hash-v1 契约与 feature-definition 常量；
  // 步骤：断言版本父子关系后沿 ranges 累加重建名称序列；
  // 预期：parent=coarse-v1、dim=500、offset=50、区间无缝铺满且名称数组全等
  // （线上填充与离线训练共用同一套特征名）。
  it("definitionMatchesVersionedRangesAndNames", () => {
    const contract = fineHashV1 as FineContract;
    // 版本链：fine-hash-v1 必须显式声明其父契约是 coarse-v1。
    expect(contract.contract_version).toBe(FINE_CONTRACT_VERSION);
    expect(contract.parent_contract_version).toBe(COARSE_CONTRACT_VERSION);
    expect(contract.feature_dim).toBe(FINE_DIM);
    expect(contract.extension_offset).toBe(COARSE_DIM);

    // 区间必须首尾相接无缝拼接：从第 50 维起逐段累加，恰好铺满 500 维。
    const names: string[] = [...COARSE_FEATURE_NAMES];
    let expectedStart = COARSE_DIM;
    for (const range of contract.ranges) {
      expect(range.start).toBe(expectedStart);
      for (let index = 0; index < range.count; index++)
        names.push(range.prefix + "_" + index);
      expectedStart += range.count;
    }
    // 名称数组全等：线上填充与离线训练使用同一套特征名，错位即测试失败。
    expect(expectedStart).toBe(FINE_DIM);
    expect(names).toEqual(FINE_FEATURE_NAMES);
  });

  // 测试点：TS 输出的 450 维扩展应与契约中 Java 生成的黄金期望值逐位相等。
  // 预置：契约内全部 golden_cases；步骤：构建特征并经 fround 折算 float32 后比较；
  // 预期：扩展段 [50,500) 逐位相等——跨语言可复现，防止在线特征与训练 schema 错位。
  it("everyGoldenCaseMatchesAllFourHundredFiftyExtensionValues", () => {
    const contract = fineHashV1 as FineContract;
    for (const goldenCase of contract.golden_cases) {
      const actual = FineFeatureBuilder.build(
        new Float32Array(COARSE_DIM),
        goldenCase.user_id,
        goldenCase.note_id,
      );
      // 期望值先经 fround 折算 float32，消除 JSON 双精度与运行时单精度的表示差。
      const expectedFloat32 = goldenCase.expected_extension.map((value) =>
        Math.fround(value),
      );
      expect(goldenCase.expected_extension).toHaveLength(FINE_DIM - COARSE_DIM);
      // 只比较扩展段 [50,500)：粗排前缀由 coarse-v1 自己的 parity 测试负责。
      expect(Array.from(actual.slice(COARSE_DIM))).toEqual(expectedFloat32);
    }
  });

  // 测试点：精排向量前 50 维必须是粗排输入的透传而非重算。
  // 预置：以可区分递增序列填充 50 维输入；步骤：构建后切片比较；
  // 预期：[0,50) 与输入逐维相等——任何一位被改动都会被发现。
  it("fineBuilderPreservesAllCoarseValues", () => {
    // 用可区分的递增序列填充，任何一位被改动都会被逐维比较发现。
    const coarse = new Float32Array(COARSE_DIM);
    for (let index = 0; index < coarse.length; index++)
      coarse[index] = Math.fround(index / 50.0);

    const fine = FineFeatureBuilder.build(coarse, "7", "42");

    expect(Array.from(fine.slice(0, COARSE_DIM))).toEqual(Array.from(coarse));
  });

  // 测试点：维度不符或 null 输入必须快速失败，防止静默产出错位特征。
  // 预置：49 维输入、null 输入与 50 维输入调用 fillIdentityExtension；
  // 步骤：三种非法调用并捕获异常；
  // 预期：消息分别匹配 /exactly 50 values/（两次）与 /exactly 500 values/。
  it("rejectsWrongSizedInputs", () => {
    expect(() =>
      FineFeatureBuilder.build(new Float32Array(COARSE_DIM - 1), "7", "42"),
    ).toThrow(/exactly 50 values/);
    expect(() => FineFeatureBuilder.build(null, "7", "42")).toThrow(
      /exactly 50 values/,
    );
    expect(() =>
      FineFeatureBuilder.fillIdentityExtension(
        new Float32Array(COARSE_DIM),
        "7",
        "42",
      ),
    ).toThrow(/exactly 500 values/);
  });

  // 测试点：stableHash 应满足确定性、值域 [0,1) 与 modulo 正数校验三性质。
  // 预置：相同参数调用两次 + modulo=0 的非法调用；
  // 步骤：比较两次结果并检查值域与异常；
  // 预期：a===b、0<=a<1、modulo<=0 抛 /modulo must be positive/。
  it("stableHashIsDeterministicAndBounded", () => {
    const a = CoarseFeatureBuilder.stableHash(
      10000,
      "42",
      "9001",
      "user_profile_0",
    );
    const b = CoarseFeatureBuilder.stableHash(
      10000,
      "42",
      "9001",
      "user_profile_0",
    );
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1);
    expect(() => CoarseFeatureBuilder.stableHash(0, "a")).toThrow(
      /modulo must be positive/,
    );
  });
});

/** 契约 JSON 的最小类型视图，仅为测试提供字段提示。 */
interface FineContract {
  contract_version: string;
  parent_contract_version: string;
  feature_dim: number;
  extension_offset: number;
  ranges: { start: number; count: number; prefix: string }[];
  golden_cases: {
    user_id: string;
    note_id: string;
    expected_extension: number[];
  }[];
}
