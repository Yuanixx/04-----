/**
 * @file vector-recall.ts
 * @brief 向量召回通道：pgvector 相似检索 + Redis 副本 + 数据库新鲜度三级降级。
 * @description 优先 pgvector ANN，其次 Redis 向量副本，最后 findTop30ByStatusAndVisibilityOrderByCreatedAtDesc 新鲜度兜底——降级查询强制 APPROVED+PUBLIC，防止降级路径泄露不可推荐笔记。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseLongStrict } from "../common/parsers";
import { DB, type Db, sql } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { NoteRepository } from "../repository/note.repository";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 按 pgvector、用户向量缓存、热门集合和数据库新鲜度的顺序执行多级向量召回。
 *
 * 首选路径要求用户与笔记向量使用相同模型名和版本，并只返回已审核的公开笔记；
 * PostgreSQL 查询失败或尚未初始化向量表时会降级到 Redis。Redis 的用户 ZSET 与热门
 * ZSET 都不可用时，最终从关系库读取最近笔记并按 72 小时窗口计算时效分。
 * 任一层失败不会向编排器抛出异常。
 */
@Injectable()
export class VectorRecall implements RecallChannel {
  private static readonly VECTOR_CACHE_PREFIX = "rec:vector:user:";
  private static readonly FALLBACK_HOT_KEY = "rec:hot:last_24h";
  private static readonly FALLBACK_BASE = 0.3;
  private static readonly FALLBACK_SCORE_SCALE = 1.0 / 1000.0;
  private static readonly RECENCY_WINDOW_HOURS = 72;
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";

  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly noteRepository: NoteRepository,
    @Inject(DB) private readonly db: Db,
  ) {}

  channelId(): string {
    return "vector";
  }

  /** 在候选预算内返回第一个可用数据源的结果；基础设施异常时为空列表。 */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      const pgResults = await this.pgvectorRecall(ctx);
      if (pgResults != null && pgResults.length > 0) {
        return pgResults.slice(0, ctx.maxCandidates);
      }

      const cacheKey = VectorRecall.VECTOR_CACHE_PREFIX + ctx.userId;
      const cached = await this.redis.zrevrange(
        cacheKey,
        0,
        ctx.maxCandidates - 1,
        "WITHSCORES",
      );
      if (cached != null && cached.length > 0) {
        const results = VectorRecall.sortByScoreDescThenId(cached)
          .slice(0, ctx.maxCandidates)
          .map(([member, score]) => ({
            noteId: parseLongStrict(member),
            channelId: this.channelId(),
            score: score != null ? Math.fround(score) : 0.0,
          }));
        return results;
      }

      const hot = await this.redis.zrevrange(
        VectorRecall.FALLBACK_HOT_KEY,
        0,
        ctx.maxCandidates - 1,
        "WITHSCORES",
      );
      if (hot != null && hot.length > 0) {
        const results = VectorRecall.sortByScoreDescThenId(hot)
          .slice(0, ctx.maxCandidates)
          .map(([member, score]) => {
            const s = score != null ? score : 0.0;
            return {
              noteId: parseLongStrict(member),
              channelId: this.channelId(),
              score: Math.fround(
                VectorRecall.FALLBACK_BASE +
                  s * VectorRecall.FALLBACK_SCORE_SCALE,
              ),
            };
          });
        return results;
      }

      return this.recencyFallbackFromDb(ctx);
    } catch {
      return [];
    }
  }

  /** 在数据库内执行余弦距离排序。返回 null 表示未命中或查询不可用，以便继续尝试缓存。 */
  private async pgvectorRecall(
    ctx: RecallContext,
  ): Promise<RecallResult[] | null> {
    try {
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
        .where("ue.user_id", "=", ctx.userId)
        .where("n.status", "=", VectorRecall.APPROVED)
        .where("n.visibility", "=", VectorRecall.PUBLIC)
        .orderBy(sql`ne.embedding <=> ue.embedding`)
        .orderBy("ne.note_id")
        .limit(ctx.maxCandidates)
        .execute();
      if (rows.length === 0) return null;
      return rows.map((row) => ({
        noteId: Number(row.note_id),
        channelId: this.channelId(),
        score: Number(row.similarity),
      }));
    } catch {
      return null;
    }
  }

  /** 从关系库构造最后一级候选，只读取公开且审核通过的最近笔记。 */
  private async recencyFallbackFromDb(
    ctx: RecallContext,
  ): Promise<RecallResult[]> {
    const recent =
      await this.noteRepository.findTop30ByStatusAndVisibilityOrderByCreatedAtDesc(
        VectorRecall.APPROVED,
        VectorRecall.PUBLIC,
      );
    if (recent.length === 0) return [];

    const now = Date.now();
    const results: RecallResult[] = [];
    for (const note of recent) {
      if (note.id == null || note.created_at == null) continue;
      const ageHours = Math.max(
        0,
        Math.trunc((now - note.created_at.getTime()) / 3600000),
      );
      const recencyScore = Math.max(
        0.0,
        1.0 - ageHours / VectorRecall.RECENCY_WINDOW_HOURS,
      );
      results.push({
        noteId: note.id,
        channelId: this.channelId(),
        score: Math.fround(recencyScore),
      });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, ctx.maxCandidates);
  }

  /** 按分数降序、笔记标识升序提供稳定排序，消除同分候选的遍历顺序差异。 */
  private static sortByScoreDescThenId(entries: string[]): [string, number][] {
    const pairs: [string, number][] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const member = entries[i];
      const score = entries[i + 1];
      // 循环条件已保证两项存在，守卫仅为满足 noUncheckedIndexedAccess。
      if (member == null || score == null) {
        continue;
      }
      pairs.push([member, Number(score)]);
    }
    return pairs.sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
  }
}
