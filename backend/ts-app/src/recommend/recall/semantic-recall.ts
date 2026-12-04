/**
 * @file semantic-recall.ts
 * @brief 语义召回通道：`sem-ngram-v1` 空间内的 pgvector 近邻，缺用户向量时退化为种子近邻。
 * @description 与向量召回共用 AnnRepository，只固定使用语义空间（字符 n-gram TF-IDF + SVD，见 ml/scripts/build_semantic_index.py）。两条路径都强制 APPROVED + PUBLIC，任何异常只让这一路贡献 0 条，不影响其余通道。
 */
import { Injectable } from "@nestjs/common";
import {
  AnnRepository,
  type AnnNeighbour,
} from "../retrieval/ann-repository";
import { SEMANTIC_SPACE } from "../retrieval/retrieval-space";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/** 语义召回通道的模型标识由空间目录统一维护，换模型必须同时提升目录里的版本号。 */
export const SEMANTIC_MODEL_NAME = SEMANTIC_SPACE.modelName;
export const SEMANTIC_MODEL_VERSION = SEMANTIC_SPACE.modelVersion;

/**
 * 语义召回：把“内容相近”这一路做成可执行查询。
 *
 * <p>与向量召回的分工：本通道只使用无需训练、按内容文本整批构建的语义空间，
 * 在没有任何行为数据的新库上也能产出候选；向量召回则使用行为训练出的双塔空间。
 * 两路共用 `note_embedding` 表，用 `model_name` 隔离，不会互相覆盖。
 */
@Injectable()
export class SemanticRecall implements RecallChannel {
  constructor(private readonly annRepository: AnnRepository) {}

  channelId(): string {
    return "semantic";
  }

  /**
   * 返回语义近邻候选，最多 {@code maxCandidates} 条。
   * 首先尝试用户向量路径；该路径无数据（用户还没聚合向量）时尝试种子近邻路径。
   * 匿名用户没有可用向量，直接返回空列表。
   */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    if (ctx.userId == null || ctx.maxCandidates <= 0) return [];
    try {
      const byUser = await this.annRepository.nearestNotesByUserVector(
        SEMANTIC_SPACE,
        ctx.userId,
        ctx.maxCandidates,
      );
      if (byUser.length > 0) return SemanticRecall.toResults(byUser);
      const bySeed = await this.annRepository.nearestNotesByUserSeed(
        SEMANTIC_SPACE,
        ctx.userId,
        ctx.maxCandidates,
      );
      return SemanticRecall.toResults(bySeed);
    } catch {
      // 语义召回是增量通道：任何失败都只让这一路贡献 0 条，交由其余通道保证 Feed 可用。
      return [];
    }
  }

  /** 近邻结果加通道标识；分数是余弦相似度，跨路比较由编排器归一化。 */
  private static toResults(neighbours: readonly AnnNeighbour[]): RecallResult[] {
    return neighbours.map((neighbour) => ({
      noteId: neighbour.noteId,
      channelId: "semantic",
      score: neighbour.similarity,
    }));
  }
}
