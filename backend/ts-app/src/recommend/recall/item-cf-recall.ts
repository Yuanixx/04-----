/**
 * @file item-cf-recall.ts
 * @brief ItemCF 召回通道：基于物品共现的协同过滤候选。
 * @description 从 Redis 共现结构展开用户已交互物品的邻居候选，过滤已交互项；共现计数语义与离线评估基线一致。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseLongStrict } from "../common/parsers";
import { DB, type Db, sql } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 从 Redis 最近行为取最多 10 个种子，再按 PostgreSQL 点赞用户的物品共现次数找候选。
 * SQL 不过滤笔记状态或可见性，最终资格由重排阶段校验；任一依赖失败时该通道返回空列表。
 */
@Injectable()
export class ItemCFRecall implements RecallChannel {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(DB) private readonly db: Db,
  ) {}

  /** 通道标识 itemcf：参与编排器去重与运行时权重键 itemCfWeight。 */
  channelId(): string {
    return "itemcf";
  }

  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      // 种子来源：Redis List user:{id}:recent_actions 头部前 10 个最近交互笔记 id。
      const actionKey = "user:" + ctx.userId + ":recent_actions";
      const recentIds = await this.redis.lrange(actionKey, 0, 9);
      // 无行为历史的用户无法构造种子，本路返回空。
      if (recentIds == null || recentIds.length === 0) {
        return [];
      }

      const seeds = recentIds.map((member) => parseLongStrict(member));
      // 种子本身进入排除集：协同过滤不应把用户刚交互过的内容再推回来。
      const excludeIds = [...seeds];
      // 共现统计自连接：l1 是"点赞过种子笔记"的行为，l2 是同一用户的其它点赞；
      // COUNT(*) 即候选笔记与种子的共现次数（简化 ItemCF，未做余弦/杰卡德加权）。
      const rows = await this.db
        .selectFrom("user_like as l1")
        .innerJoin("user_like as l2", (join) =>
          join
            .onRef("l1.user_id", "=", "l2.user_id")
            .onRef("l1.note_id", "!=", "l2.note_id"),
        )
        .select([
          sql<number>`l2.note_id`.as("note_id"),
          sql<number>`COUNT(*)`.as("cnt"),
        ])
        .where("l1.note_id", "in", seeds)
        .where("l2.note_id", "not in", excludeIds)
        .groupBy("l2.note_id")
        // 共现次数降序取前 maxCandidates 条作为本路配额。
        .orderBy(sql`COUNT(*)`, "desc")
        .limit(ctx.maxCandidates)
        .execute();

      const results: RecallResult[] = [];
      // 与 tag 通道一致的位置分：共现排名越靠前分数越高，跨通道可比性交给编排器归一化。
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const noteId = row == null ? undefined : Number(row.note_id);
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
      // Redis 或数据库任一依赖失败都整路降级为空，不影响其他通道。
      return [];
    }
  }
}
