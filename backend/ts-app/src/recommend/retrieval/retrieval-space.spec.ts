import { describe, expect, it } from "vitest";
import {
  describeSpace,
  findRetrievalSpace,
  RETRIEVAL_SPACES,
  SEMANTIC_SPACE,
  TWO_TOWER_SPACE,
} from "./retrieval-space";

/**
 * 空间目录契约测试：模型身份、维度与查找语义都是前后端和离线脚本之间的硬约定。
 * 改动这里必须同步 ml/scripts 的产出脚本与验收断言，因此逐项锁定。
 */
describe("RetrievalSpace", () => {
  // 测试点：目录里的模型身份必须与离线脚本写库时的常量逐字一致。
  // 预期：双塔与语义空间的 model_name/version 固定，维度等于 pgvector 契约 128。
  it("pinsModelIdentityAndDimension", () => {
    expect(TWO_TOWER_SPACE).toMatchObject({
      id: "two_tower",
      modelName: "two-tower-v1",
      modelVersion: "1",
      dim: 128,
    });
    expect(SEMANTIC_SPACE).toMatchObject({
      id: "semantic",
      modelName: "sem-ngram-v1",
      modelVersion: "1",
      dim: 128,
    });
    expect(RETRIEVAL_SPACES.map((space) => space.id)).toEqual([
      "two_tower",
      "semantic",
    ]);
  });

  // 测试点：查找只接受目录内 id，空白与未知值一律返回 null（由调用方回退默认空间）。
  it("rejectsUnknownSpaceIds", () => {
    expect(findRetrievalSpace("two_tower")).toBe(TWO_TOWER_SPACE);
    expect(findRetrievalSpace(" semantic ")).toBe(SEMANTIC_SPACE);
    expect(findRetrievalSpace("bootstrap")).toBeNull();
    expect(findRetrievalSpace("")).toBeNull();
    expect(findRetrievalSpace("  ")).toBeNull();
    expect(findRetrievalSpace(null)).toBeNull();
    expect(findRetrievalSpace(undefined)).toBeNull();
  });

  // 测试点：日志/验收用展示串固定为 model@version，避免各处自行拼接出不一致格式。
  it("formatsSpaceForLogs", () => {
    expect(describeSpace(TWO_TOWER_SPACE)).toBe("two-tower-v1@1");
    expect(describeSpace(SEMANTIC_SPACE)).toBe("sem-ngram-v1@1");
  });
});
