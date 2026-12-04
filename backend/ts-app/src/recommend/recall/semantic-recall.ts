/**
 * @file semantic-recall.ts
 * @brief 语义召回通道：pgvector 上 user→note 余弦近邻，缺用户向量时退化为种子近邻。
 * @description 读取离线 `sem-ngram-v1` 语义向量（字符 n-gram TF-IDF + SVD，见 ml/scripts/build_semantic_index.py）：优先用用户向量做 ANN；没有用户向量时取该用户最近一条正反馈笔记作种子做 item-to-item 近邻。两条路径都强制 APPROVED + PUBLIC，异常一律返回空列表，不影响其余通道。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, type Db, sql } from "../../db/kysely";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 语义向量召回的模型标识，必须与离线构建脚本的 `SEMANTIC_MODEL_NAME`/`_VERSION` 一致。
 * 换模型（换 n-gram 区间、换维度或换算法）必须同时提升版本号，避免在线读到不同空间的向量。
 */
export const SEMANTIC_MODEL_NAME = "sem-ngram-v1";
export const SEMANTIC_MODEL_VERSION = "1";

/** 单行查询结果：pg 驱动的 BIGINT 可能以字符串返回，统一在此声明并转 number。 */
interface SemanticRow {
  note_id: number | string;
  similarity: number | string;
}

/**
 * 语义召回：把“内容相近”这一路从占位说明变成可执行查询。
 *
 * <p>与向量召回的区别：向量召回要求用户与笔记向量来自同一训练模型且模型自动下载；
 * 语义召回只依赖离线脚本产出的确定性字符 n-gram 向量，因而在没有任何预训练模型的环境
 * 也能复盘。两路共用 `note_embedding` 表，用 `model_name` 隔离，不会互相覆盖。
 */
@Injectable()
export class SemanticRecall implements RecallChannel {
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";

  constructor(@Inject(DB) private readonly db: Db) {}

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
      const byUser = await this.recallByUserVector(ctx.userId, ctx.maxCandidates);
      if (byUser.length > 0) return byUser;
      return await this.recallBySeedNote(ctx.userId, ctx.maxCandidates);
    } catch {
      // 语义召回是增量通道：任何失败都只让这一路贡献 0 条，交由其余通道保证 Feed 可用。
      return [];
    }
  }

  /** 用户向量 → 笔记向量的余弦近邻；没有用户向量时返回空数组。 */
  private async recallByUserVector(
    userId: number,
    limit: number,
  ): Promise<RecallResult[]> {
    const rows = await this.db
      .selectFrom("user_embedding as ue")
      .innerJoin("note_embedding as ne", (join) =>
        join
          .onRef("ne.model_name", "=", "ue.model_name")
          .onRef("ne.model_version", "=", "ue.model_version"),
      )
      .innerJoin("note as n", "n.id", "ne.note_id")
      .select([
        "ne.note_id",
        sql<number>`1 - (ne.embedding <=> ue.embedding)`.as("similarity"),
      ])
      .where("ue.user_id", "=", userId)
      .where("ue.model_name", "=", SEMANTIC_MODEL_NAME)
      .where("ue.model_version", "=", SEMANTIC_MODEL_VERSION)
      .where("n.status", "=", SemanticRecall.APPROVED)
      .where("n.visibility", "=", SemanticRecall.PUBLIC)
      .orderBy(sql`ne.embedding <=> ue.embedding`)
      .orderBy("ne.note_id")
      .limit(limit)
      .execute();
    return SemanticRecall.toResults(rows);
  }

  /**
   * 种子近邻：取用户最近一条点过赞且在语义索引里的笔记作为查询点，
   * 在同类模型向量上做 item-to-item 近邻，并排除种子自身。
   */
  private async recallBySeedNote(
    userId: number,
    limit: number,
  ): Promise<RecallResult[]> {
    const seeds = await this.db
      .selectFrom("user_like as ul")
      .innerJoin("note_embedding as seed", "seed.note_id", "ul.note_id")
      .select("seed.note_id")
      .where("ul.user_id", "=", userId)
      .where("seed.model_name", "=", SEMANTIC_MODEL_NAME)
      .where("seed.model_version", "=", SEMANTIC_MODEL_VERSION)
      .orderBy("ul.created_at", "desc")
      .limit(1)
      .execute();
    const seedRow = seeds[0];
    if (seedRow == null) return [];
    const seedNoteId = Number(seedRow.note_id);

    const sameSpace = sql`(
      SELECT embedding FROM note_embedding
      WHERE note_id = ${seedNoteId} AND model_name = ${SEMANTIC_MODEL_NAME}
        AND model_version = ${SEMANTIC_MODEL_VERSION}
    )`;
    const rows = await this.db
      .selectFrom("note_embedding as ne")
      .innerJoin("note as n", "n.id", "ne.note_id")
      .select(["ne.note_id", sql<number>`1 - (ne.embedding <=> ${sameSpace})`.as("similarity")])
      .where("ne.model_name", "=", SEMANTIC_MODEL_NAME)
      .where("ne.model_version", "=", SEMANTIC_MODEL_VERSION)
      .where("ne.note_id", "!=", seedNoteId)
      .where("n.status", "=", SemanticRecall.APPROVED)
      .where("n.visibility", "=", SemanticRecall.PUBLIC)
      .orderBy(sql`ne.embedding <=> ${sameSpace}`)
      .orderBy("ne.note_id")
      .limit(limit)
      .execute();
    return SemanticRecall.toResults(rows);
  }

  /** 归一化驱动返回值：过滤非有限相似度，保留 noteId 为数字形态。 */
  private static toResults(rows: readonly SemanticRow[]): RecallResult[] {
    const results: RecallResult[] = [];
    for (const row of rows) {
      const noteId = Number(row.note_id);
      const similarity = Number(row.similarity);
      if (!Number.isFinite(noteId) || !Number.isFinite(similarity)) continue;
      results.push({ noteId, channelId: "semantic", score: similarity });
    }
    return results;
  }
}
