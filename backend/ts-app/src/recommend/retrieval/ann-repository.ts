/**
 * @file ann-repository.ts
 * @brief pgvector 近邻查询的唯一实现：用户向量→笔记、种子笔记→笔记，按空间严格隔离。
 * @description 召回通道只允许通过本仓库访问向量表，避免同一段 cosine SQL 在多处漂移。所有查询强制 APPROVED + PUBLIC，且 ue/ne 必须同 model_name + model_version——跨空间混排会让余弦分数失去可比性。数据库异常原样上抛，由通道边界决定降级。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, type Db, sql } from "../../db/kysely";
import type { RetrievalSpace } from "./retrieval-space";

/** 一条近邻结果：笔记 ID 与余弦相似度（1 - 余弦距离，取值 [-1,1]）。 */
export interface AnnNeighbour {
  noteId: number;
  similarity: number;
}

/** 近邻查询行：BIGINT 可能以字符串返回，统一在此声明后转 number。 */
interface AnnRow {
  note_id: number | string;
  similarity: number | string;
}

/** 正反馈种子行：只用到笔记 ID 与互动时间，用于挑选最新种子。 */
interface SeedRow {
  note_id: number | string;
  created_at: Date | string;
}

/** 候选笔记可见性常量：降级与主路径共用同一组，避免两套口径。 */
const APPROVED = "APPROVED";
const PUBLIC = "PUBLIC";

/**
 * 把查询行规范化为近邻结果：过滤非有限 noteId/相似度，不让 NaN 进入排序层。
 */
export function toNeighbours(rows: readonly AnnRow[]): AnnNeighbour[] {
  const results: AnnNeighbour[] = [];
  for (const row of rows) {
    const noteId = Number(row.note_id);
    const similarity = Number(row.similarity);
    if (!Number.isFinite(noteId) || !Number.isFinite(similarity)) continue;
    results.push({ noteId, similarity });
  }
  return results;
}

/**
 * 向量近邻仓库。
 *
 * <p>两条查询路径与离线产出一一对应：用户向量来自 `user_embedding`（双塔/语义脚本聚合），
 * 种子近邻在没有用户向量时用用户最近一条正反馈笔记作为查询点，等价于 item-to-item。
 * 两路都不会跨空间取数，因此上游切换 model/version 不会与旧向量混算。
 */
@Injectable()
export class AnnRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * 用户向量 → 笔记向量余弦近邻。
   *
   * @param space 目标空间；只读取该 model_name + model_version 的行
   * @param userId 认证用户 ID
   * @param limit 返回上限
   * @returns 近邻列表；该用户在此空间没有向量时为空数组（调用方继续降级）
   */
  async nearestNotesByUserVector(
    space: RetrievalSpace,
    userId: number,
    limit: number,
  ): Promise<AnnNeighbour[]> {
    if (limit <= 0) return [];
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
      .where("ue.model_name", "=", space.modelName)
      .where("ue.model_version", "=", space.modelVersion)
      .where("n.status", "=", APPROVED)
      .where("n.visibility", "=", PUBLIC)
      .orderBy(sql`ne.embedding <=> ue.embedding`)
      .orderBy("ne.note_id")
      .limit(limit)
      .execute();
    return toNeighbours(rows);
  }

  /**
   * 种子笔记 → 笔记向量余弦近邻（item-to-item）。
   *
   * <p>种子取用户最近一条“在目标空间里已有向量”的点赞或收藏笔记；两者都取时间最新的一条，
   * 再按互动时间取更晚者。种子自身从结果中排除，避免返回用户刚互动过的同一条内容。
   *
   * @returns 近邻列表；没有可用种子时为空数组
   */
  async nearestNotesByUserSeed(
    space: RetrievalSpace,
    userId: number,
    limit: number,
  ): Promise<AnnNeighbour[]> {
    if (limit <= 0) return [];
    const seedNoteId = await this.latestSeedNoteId(space, userId);
    if (seedNoteId == null) return [];

    const sameSpace = sql`(
      SELECT embedding FROM note_embedding
      WHERE note_id = ${seedNoteId} AND model_name = ${space.modelName}
        AND model_version = ${space.modelVersion}
    )`;
    const rows = await this.db
      .selectFrom("note_embedding as ne")
      .innerJoin("note as n", "n.id", "ne.note_id")
      .select([
        "ne.note_id",
        sql<number>`1 - (ne.embedding <=> ${sameSpace})`.as("similarity"),
      ])
      .where("ne.model_name", "=", space.modelName)
      .where("ne.model_version", "=", space.modelVersion)
      .where("ne.note_id", "!=", seedNoteId)
      .where("n.status", "=", APPROVED)
      .where("n.visibility", "=", PUBLIC)
      .orderBy(sql`ne.embedding <=> ${sameSpace}`)
      .orderBy("ne.note_id")
      .limit(limit)
      .execute();
    return toNeighbours(rows);
  }

  /** 在点赞与收藏两类正反馈里挑互动时间最新的、且在该空间已有向量的笔记。 */
  private async latestSeedNoteId(
    space: RetrievalSpace,
    userId: number,
  ): Promise<number | null> {
    const [liked, favorited] = await Promise.all([
      this.latestLikedNoteWithVector(space, userId),
      this.latestFavoritedNoteWithVector(space, userId),
    ]);
    if (liked == null) return favorited?.at ?? null;
    if (favorited == null) return liked.at;
    return favorited.at > liked.at ? favorited.noteId : liked.noteId;
  }

  /** 最近一条点过赞且在目标空间有向量的笔记。 */
  private async latestLikedNoteWithVector(
    space: RetrievalSpace,
    userId: number,
  ): Promise<{ noteId: number; at: number } | null> {
    const rows = await this.db
      .selectFrom("user_like as ul")
      .innerJoin("note_embedding as ne", "ne.note_id", "ul.note_id")
      .select(["ul.note_id", "ul.created_at"])
      .where("ul.user_id", "=", userId)
      .where("ne.model_name", "=", space.modelName)
      .where("ne.model_version", "=", space.modelVersion)
      .orderBy("ul.created_at", "desc")
      .limit(1)
      .execute();
    return toSeed(rows);
  }

  /** 最近一条收藏且在目标空间有向量的笔记。 */
  private async latestFavoritedNoteWithVector(
    space: RetrievalSpace,
    userId: number,
  ): Promise<{ noteId: number; at: number } | null> {
    const rows = await this.db
      .selectFrom("user_favorite as uf")
      .innerJoin("note_embedding as ne", "ne.note_id", "uf.note_id")
      .select(["uf.note_id", "uf.created_at"])
      .where("uf.user_id", "=", userId)
      .where("ne.model_name", "=", space.modelName)
      .where("ne.model_version", "=", space.modelVersion)
      .orderBy("uf.created_at", "desc")
      .limit(1)
      .execute();
    return toSeed(rows);
  }
}

/** 种子行规范化：非有限笔记 ID 视为没有种子；时间缺失按 0 处理，仍可被另一路取代。 */
function toSeed(
  rows: readonly SeedRow[],
): { noteId: number; at: number } | null {
  const row = rows[0];
  if (row == null) return null;
  const noteId = Number(row.note_id);
  if (!Number.isFinite(noteId)) return null;
  const at =
    row.created_at instanceof Date
      ? row.created_at.getTime()
      : Date.parse(String(row.created_at));
  return { noteId, at: Number.isFinite(at) ? at : 0 };
}
