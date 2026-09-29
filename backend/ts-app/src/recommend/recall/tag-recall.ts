/**
 * @file tag-recall.ts
 * @brief 标签召回通道：基于用户兴趣标签匹配的候选。
 * @description 读用户兴趣 ZSet（行为投影写入）取 top 标签，经标签倒排结构取候选；兴趣分作为通道内排序信号。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, type Db, sql } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 取 Redis 中用户兴趣分最高的 5 个标签，匹配 PostgreSQL 最近 7 天的 APPROVED + PUBLIC 笔记。
 * 结果按创建时间倒序赋予路内位置分；Redis 或数据库失败时返回空列表。
 */
@Injectable()
export class TagRecall implements RecallChannel {
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";

  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(DB) private readonly db: Db,
  ) {}

  /** 通道标识：用于编排器去重决胜、channelCounts 观测与运行时权重键拼接。 */
  channelId(): string {
    return "tag";
  }

  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      // 候选来源一：Redis ZSet user:{id}:tag_interests，member=标签名、score=兴趣分，
      // 取 Top5 作为本路的匹配标签集。
      const tagKey = "user:" + ctx.userId + ":tag_interests";
      const topTags = await this.redis.zrevrange(tagKey, 0, 4);
      // 无兴趣标签（新用户或画像为空）时本路直接放弃，不产生候选。
      if (topTags == null || topTags.length === 0) {
        return [];
      }

      // 候选来源二：PostgreSQL 近 7 天笔记按标签匹配，截断配额由 ctx.maxCandidates 控制。
      const after = new Date(Date.now() - 7 * 86400 * 1000);
      const rows = await this.db
        .selectFrom("note as n")
        .innerJoin("note_tag as nt", "n.id", "nt.note_id")
        // 一篇笔记命中多个标签会产生多行，MAX(created_at) 配合 groupBy 去重。
        .select(["n.id", sql<Date>`MAX(n.created_at)`.as("latest_created_at")])
        // 双重资格过滤：仅审核通过且公开可见的笔记可进入推荐池。
        .where("n.status", "=", TagRecall.APPROVED)
        .where("n.visibility", "=", TagRecall.PUBLIC)
        .where("n.created_at", ">", after)
        .where("nt.tag", "in", topTags)
        .groupBy("n.id")
        // 最新创建优先，保证标签匹配结果的时效性。
        .orderBy("latest_created_at", "desc")
        .limit(ctx.maxCandidates)
        .execute();

      const results: RecallResult[] = [];
      // 路内位置分 1 - i/n：按排名线性衰减，供编排器做路内 min-max 归一化后跨通道比较。
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const noteId = row == null ? undefined : Number(row.id);
        // i < rows.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
        if (noteId == null) {
          continue;
        }
        results.push({
          noteId,
          channelId: this.channelId(),
          score: 1.0 - i / rows.length,
        });
      }
      return results;
    } catch {
      // Redis 或数据库故障静默降级为空列表，不拖垮其余六路召回。
      return [];
    }
  }
}
