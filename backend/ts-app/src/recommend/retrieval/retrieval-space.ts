/**
 * @file retrieval-space.ts
 * @brief 召回向量空间目录：模型名/版本/维度常量与空间查找。
 * @description 向量只在同一空间内可比——user_embedding 与 note_embedding 必须 model_name+model_version 完全一致。空间目录集中声明在线允许读取的模型身份，禁止在 SQL 或召回通道里散落模型字符串；未知 id 一律返回 null，由调用方降级而不是抛错。
 */
import { EMBEDDING_DIM } from "../feature/feature-definition";

/** 在线可切换的向量空间标识，与运行时配置 `recall.vectorSpaceId` 的取值一一对应。 */
export type RetrievalSpaceId = "two_tower" | "semantic";

/**
 * 一个向量空间：由离线脚本整批产出并写入 pgvector，在线链路只读。
 * 先训练后导出意味着新笔记在下一批导出前不进入该空间；这是刻意取舍，
 * 避免在线拿随机占位向量参与余弦比较。
 */
export interface RetrievalSpace {
  readonly id: RetrievalSpaceId;
  readonly modelName: string;
  readonly modelVersion: string;
  readonly dim: number;
  /** 该空间的离线产出脚本路径，用于日志与验收断言溯源。 */
  readonly producer: string;
}

/**
 * 双塔空间（向量召回主空间）：`ml/scripts/train_two_tower.py` 训练后由
 * `ml/scripts/export_recall_index.py` 把 user_embeddings.npy / note_embeddings.npy 落库。
 */
export const TWO_TOWER_SPACE: RetrievalSpace = {
  id: "two_tower",
  modelName: "two-tower-v1",
  modelVersion: "1",
  dim: EMBEDDING_DIM,
  producer: "ml/scripts/export_recall_index.py",
};

/** 语义空间（语义召回通道）：字符 n-gram TF-IDF + SVD，见 ml/scripts/build_semantic_index.py。 */
export const SEMANTIC_SPACE: RetrievalSpace = {
  id: "semantic",
  modelName: "sem-ngram-v1",
  modelVersion: "1",
  dim: EMBEDDING_DIM,
  producer: "ml/scripts/build_semantic_index.py",
};

/** 空间目录：顺序即运维切换时的推荐顺序；新增空间必须同时补离线产出与覆盖率门禁。 */
export const RETRIEVAL_SPACES: readonly RetrievalSpace[] = [
  TWO_TOWER_SPACE,
  SEMANTIC_SPACE,
];

/**
 * 按 id 精确查找空间。
 *
 * @param id 运行时配置或代码里传入的空间标识
 * @returns 命中的空间；null/空白/未知 id 返回 null（调用方据此回退默认空间）
 */
export function findRetrievalSpace(
  id: string | null | undefined,
): RetrievalSpace | null {
  if (id == null) return null;
  const normalized = id.trim();
  if (normalized === "") return null;
  for (const space of RETRIEVAL_SPACES) {
    if (space.id === normalized) return space;
  }
  return null;
}

/** 空间的 `model@version` 展示串，供日志、指标与验收断言使用。 */
export function describeSpace(space: RetrievalSpace): string {
  return space.modelName + "@" + space.modelVersion;
}
