/**
 * @file vector-recall.ts
 * @brief 向量召回通道：训练空间的 pgvector 近邻 → 种子近邻 → 热门池 → 新鲜度四级降级。
 * @description 主路径只读离线训练并导出的双塔空间（默认 two-tower-v1），user 与 note 向量必须同空间；用户没有向量时退到同一空间的 item-to-item 种子近邻，仍无结果才用 Redis 热门池与数据库新鲜度兜底。所有降级查询都强制 APPROVED+PUBLIC，任一层失败不向编排器抛异常。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseLongStrict } from "../common/parsers";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { NoteRepository } from "../repository/note.repository";
import {
  AnnRepository,
  type AnnNeighbour,
} from "../retrieval/ann-repository";
import { RetrievalSpacesService } from "../retrieval/retrieval-spaces.service";
import type { RetrievalSpace } from "../retrieval/retrieval-space";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 向量召回通道。
 *
 * <p>顺序设计意图：前两级在同一个训练空间内做真正的相似度计算，分数可比；
 * 后两级只在“没有任何向量证据”时保证 Feed 有内容，分数经固定缩放后不会压过前两级。
 * `rec:vector:user:*` 这类没有写入方的缓存层已被移除，避免假装存在一层真实缓存。
 */
@Injectable()
export class VectorRecall implements RecallChannel {
  private static readonly FALLBACK_HOT_KEY = "rec:hot:last_24h";
  private static readonly FALLBACK_BASE = 0.3;
  private static readonly FALLBACK_SCORE_SCALE = 1.0 / 1000.0;
  private static readonly RECENCY_WINDOW_HOURS = 72;
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";

  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly noteRepository: NoteRepository,
    private readonly annRepository: AnnRepository,
    private readonly spaces: RetrievalSpacesService,
  ) {}

  channelId(): string {
    return "vector";
  }

  /** 按训练空间近邻、热门池、数据库新鲜度的顺序返回候选；基础设施异常时为空列表。 */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    if (ctx.maxCandidates <= 0) return [];
    try {
      const trained = await this.recallFromTrainedSpace(ctx);
      if (trained.length > 0) return trained;
      return await this.recallFromFallbacks(ctx);
    } catch {
      return [];
    }
  }

  /** 训练空间内：先用用户向量，再用种子笔记近邻；匿名用户直接跳过（没有可用的向量证据）。 */
  private async recallFromTrainedSpace(
    ctx: RecallContext,
  ): Promise<RecallResult[]> {
    if (ctx.userId == null) return [];
    const space: RetrievalSpace = await this.spaces.vectorSpace();
    const byUser = await this.annRepository.nearestNotesByUserVector(
      space,
      ctx.userId,
      ctx.maxCandidates,
    );
    if (byUser.length > 0) return VectorRecall.toResults(byUser);
    const bySeed = await this.annRepository.nearestNotesByUserSeed(
      space,
      ctx.userId,
      ctx.maxCandidates,
    );
    return VectorRecall.toResults(bySeed);
  }

  /** 无向量证据时的兜底：Redis 热度池优先，其次数据库最近笔记的时效分。 */
  private async recallFromFallbacks(
    ctx: RecallContext,
  ): Promise<RecallResult[]> {
    const hot = await this.redis.zrevrange(
      VectorRecall.FALLBACK_HOT_KEY,
      0,
      ctx.maxCandidates - 1,
      "WITHSCORES",
    );
    if (hot != null && hot.length > 0) {
      return VectorRecall.sortByScoreDescThenId(hot)
        .slice(0, ctx.maxCandidates)
        .map(([member, score]) => ({
          noteId: parseLongStrict(member),
          channelId: this.channelId(),
          score: Math.fround(
            VectorRecall.FALLBACK_BASE +
              score * VectorRecall.FALLBACK_SCORE_SCALE,
          ),
        }));
    }

    return this.recencyFallbackFromDb(ctx);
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

  /** 近邻结果加通道标识；分数保留余弦相似度，交给编排器做路内归一化。 */
  private static toResults(neighbours: readonly AnnNeighbour[]): RecallResult[] {
    return neighbours.map((neighbour) => ({
      noteId: neighbour.noteId,
      channelId: "vector",
      score: neighbour.similarity,
    }));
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
