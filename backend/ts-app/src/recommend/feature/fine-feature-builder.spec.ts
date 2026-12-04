import { describe, expect, it } from "vitest";
import fineV2 from "../feature-contracts/fine-v2.json";
import { FineFeatureBuilder } from "./fine-feature-builder";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";
import type { FineFeatureInput } from "./fine-feature-input";
import {
  COARSE_CONTRACT_VERSION,
  COARSE_DIM,
  COARSE_FEATURE_NAMES,
  FINE_CONTRACT_VERSION,
  FINE_DIM,
  FINE_FEATURE_NAMES,
} from "./feature-definition";

/**
 * {@code fine-v2} 500 维精排输入的契约一致性测试。重点验证前 50 维粗排前缀不变、
 * 450 维扩展与离线 Python 构造器逐维相等，避免在线特征与模型训练 schema 错位。
 */
describe("FineFeatureParityTest", () => {
  // 测试点：契约 JSON 的版本链/维度/扩展起点/区间命名应与代码常量逐一吻合。
  // 预置：读取 fine-v2 契约与 feature-definition 常量；
  // 步骤：断言版本父子关系后沿 ranges 累加重建名称序列；
  // 预期：parent=coarse-v1、dim=500、offset=50、区间无缝铺满且名称数组全等。
  it("definitionMatchesVersionedRangesAndNames", () => {
    const contract = fineV2 as unknown as FineContract;
    expect(contract.contract_version).toBe(FINE_CONTRACT_VERSION);
    expect(contract.parent_contract_version).toBe(COARSE_CONTRACT_VERSION);
    expect(contract.feature_dim).toBe(FINE_DIM);
    expect(contract.extension_offset).toBe(COARSE_DIM);

    const names: string[] = [...COARSE_FEATURE_NAMES];
    let expectedStart = COARSE_DIM;
    for (const range of contract.ranges) {
      expect(range.start).toBe(expectedStart);
      for (let index = 0; index < range.count; index++)
        names.push(range.prefix + "_" + index);
      expectedStart += range.count;
    }
    expect(expectedStart).toBe(FINE_DIM);
    expect(names).toEqual(FINE_FEATURE_NAMES);
  });

  // 测试点：TS 输出的 450 维扩展应与契约中离线生成的黄金期望值逐位相等。
  // 预置：契约内全部 golden_cases（完整在线快照）；步骤：构造快照输入并比较扩展段；
  // 预期：扩展段 [50,500) 逐位相等——跨语言可复现，防止在线特征与训练 schema 错位。
  it("everyGoldenCaseMatchesAllFourHundredFiftyExtensionValues", () => {
    const contract = fineV2 as unknown as FineContract;
    expect(contract.golden_cases.length).toBeGreaterThanOrEqual(3);
    for (const goldenCase of contract.golden_cases) {
      const actual = FineFeatureBuilder.build(
        new Float32Array(COARSE_DIM),
        toInput(goldenCase),
      );
      // 期望值先经 fround 折算 float32，消除 JSON 双精度与运行时单精度的表示差。
      const expectedFloat32 = goldenCase.expected_extension.map((value) =>
        Math.fround(value),
      );
      expect(goldenCase.expected_extension).toHaveLength(FINE_DIM - COARSE_DIM);
      expect(Array.from(actual.slice(COARSE_DIM))).toEqual(expectedFloat32);
    }
  });

  // 测试点：精排向量前 50 维必须是粗排输入的透传而非重算。
  // 预置：以可区分递增序列填充 50 维输入；步骤：构建后切片比较；
  // 预期：[0,50) 与输入逐维相等——任何一位被改动都会被发现。
  it("fineBuilderPreservesAllCoarseValues", () => {
    const coarse = new Float32Array(COARSE_DIM);
    for (let index = 0; index < coarse.length; index++)
      coarse[index] = Math.fround(index / 50.0);

    const fine = FineFeatureBuilder.build(coarse, toInput(goldenCaseAt(0)));

    expect(Array.from(fine.slice(0, COARSE_DIM))).toEqual(Array.from(coarse));
  });

  // 测试点：扩展段必须全部落在 [0,1] 且不是常量占位。
  // 预置：active_user_with_history 快照；步骤：统计扩展段的取值范围与去重值数量；
  // 预期：范围 [0,1] 且去重值不少于 40（真实统计、标签与身份桶同时生效）。
  it("extensionStaysNormalizedAndNonDegenerate", () => {
    const fine = FineFeatureBuilder.build(
      new Float32Array(COARSE_DIM),
      toInput(goldenCaseAt(0)),
    );
    const extension = Array.from(fine.slice(COARSE_DIM));
    for (const value of extension) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(new Set(extension).size).toBeGreaterThanOrEqual(40);
  });

  // 测试点：维度不符或 null 输入必须快速失败，防止静默产出错位特征。
  // 预置：49 维输入、null 输入与 50 维输入调用 fillExtension；
  // 步骤：三种非法调用并捕获异常；
  // 预期：消息分别匹配 /exactly 50 values/（两次）与 /exactly 500 values/。
  it("rejectsWrongSizedInputs", () => {
    const input = toInput(goldenCaseAt(0));
    expect(() =>
      FineFeatureBuilder.build(new Float32Array(COARSE_DIM - 1), input),
    ).toThrow(/exactly 50 values/);
    expect(() => FineFeatureBuilder.build(null, input)).toThrow(
      /exactly 50 values/,
    );
    expect(() =>
      FineFeatureBuilder.fillExtension(new Float32Array(COARSE_DIM), input),
    ).toThrow(/exactly 500 values/);
  });

  // 测试点：stableHash/stableBucket 应满足确定性、值域与参数校验。
  // 预置：相同参数调用两次 + modulo=0 的非法调用；
  // 步骤：比较两次结果并检查值域/桶域与异常；
  // 预期：a===b、0<=a<1、0<=bucket<32、非法参数抛参数异常。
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
    const bucket = CoarseFeatureBuilder.stableBucket(32, "42", "user_profile_0");
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(32);
    expect(() => CoarseFeatureBuilder.stableHash(0, "a")).toThrow(
      /modulo must be positive/,
    );
  });
});

function goldenCaseAt(index: number): GoldenCase {
  return (fineV2 as unknown as FineContract).golden_cases[
    index
  ] as GoldenCase;
}

/** 把契约 golden case 的 JSON 结构映射成在线快照结构。 */
function toInput(goldenCase: GoldenCase): FineFeatureInput {
  return {
    userId: goldenCase.user_id,
    noteId: goldenCase.note_id,
    timestampSeconds: goldenCase.timestamp,
    user: {
      exposure: goldenCase.user.exposure,
      click: goldenCase.user.click,
      like: goldenCase.user.like,
      collect: goldenCase.user.collect,
      comment: goldenCase.user.comment,
      activityCount: goldenCase.user.activity_count,
    },
    userTags: goldenCase.user_tags,
    userCategory: {
      exposure: goldenCase.user_category.exposure,
      click: goldenCase.user_category.click,
    },
    note: {
      categoryId: goldenCase.note.category_id,
      authorId: goldenCase.note.author_id,
      contentLength: goldenCase.note.content_length,
      imageCount: goldenCase.note.image_count,
      ageHours: goldenCase.note.age_hours,
      exposure: goldenCase.note.exposure,
      click: goldenCase.note.click,
      like: goldenCase.note.like,
      collect: goldenCase.note.collect,
      comment: goldenCase.note.comment,
      authorExposure: goldenCase.note.author_exposure,
      authorClick: goldenCase.note.author_click,
      tags: goldenCase.note.tags,
    },
    recentCategories: goldenCase.recent_categories,
  };
}

/** 契约 JSON 的最小类型视图，仅为测试提供字段提示。 */
interface GoldenCase {
  name: string;
  user_id: string;
  note_id: string;
  timestamp: number;
  user: {
    exposure: number;
    click: number;
    like: number;
    collect: number;
    comment: number;
    activity_count: number;
  };
  user_tags: string[];
  user_category: { exposure: number; click: number };
  note: {
    category_id: string;
    author_id: string;
    content_length: number;
    image_count: number;
    age_hours: number;
    exposure: number;
    click: number;
    like: number;
    collect: number;
    comment: number;
    author_exposure: number;
    author_click: number;
    tags: string[];
  };
  recent_categories: string[];
  expected_extension: number[];
}

interface FineContract {
  contract_version: string;
  parent_contract_version: string;
  feature_dim: number;
  extension_offset: number;
  ranges: { start: number; count: number; prefix: string }[];
  golden_cases: GoldenCase[];
}
