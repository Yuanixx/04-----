/**
 * @file item-cf-recall.ts
 * @brief ItemCF 召回通道：优先消费离线相似表，缺失时回退在线共现统计。
 * @description 数据来源分两级：①`rec:itemcf:sim:{noteId}` ZSET 由 `ml/scripts/build_itemcf.py`
 * 离线产出并写入，覆盖全量时间窗、带时间衰减；②离线表为空（新部署或新物品）时退回
 * PostgreSQL `user_like` 自连接共现。两级都排除种子自身，避免把刚交互过的内容推回来。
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

/** 离线相似表键前缀，与 `build_itemcf.py --redis-prefix` 默认值保持一致。 */
export const ITEMCF_SIM_PREFIX = "rec:itemcf:sim:";
/** 每个种子最多展开的离线邻居数，避免单种子热点撑爆候选集。 */
const MAX_NEIGHBORS_PER_SEED = 50;

/**
 * 从 Redis 最近行为取最多 10 个种子：先查离线相似表，无结果再按在线共现回退。
 * 任一依赖失败时返回空列表，由编排器按单路降级处理。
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
      const seeds: number[] = [];
      for (const member of recentIds) {
        try {
          seeds.push(parseLongStrict(member));
        } catch {
          // 非法成员跳过，不因单条脏数据放弃整路。
        }
      }
      if (seeds.length === 0) {
        return [];
      }

      const offline = await this.recallFromOfflineTable(seeds, ctx);
      if (offline.length > 0) {
        return offline;
      }
      return await this.recallFromCooccurrence(seeds, ctx);
    } catch {
      // Redis 或数据库任一依赖失败都整路降级为空，不影响其他通道。
      return [];
    }
  }

  /**
   * 展开离线相似表：合并各种子的邻居并取每个候选的最高相似度。
   *
   * 排序不变量：相似度降序 → noteId 升序，保证同一份 Redis 数据多次召回顺序一致。
   * 任一种子读取失败只跳过该种子；全部为空时返回空数组，由调用方决定是否回退。
   */
  private async recallFromOfflineTable(
    seeds: number[],
    ctx: RecallContext,
  ): Promise<RecallResult[]> {
    const limit = Math.max(1, Math.min(MAX_NEIGHBORS_PER_SEED, ctx.maxCandidates));
    const seedSet = new Set(seeds);
    const best = new Map<number, number>();

    for (const seed of seeds) {
      let entries: string[];
      try {
        entries = await this.redis.zrevrange(
          ITEMCF_SIM_PREFIX + seed,
          0,
          limit - 1,
          "WITHSCORES",
        );
      } catch {
        continue;
      }
      if (entries == null || entries.length === 0) {
        continue;
      }
      for (let i = 0; i + 1 < entries.length; i += 2) {
        const rawId = entries[i];
        const rawScore = entries[i + 1];
        if (rawId == null || rawScore == null) {
          continue;
        }
        let noteId: number;
        try {
          noteId = parseLongStrict(rawId);
        } catch {
          continue;
        }
        const score = Number(rawScore);
        if (!Number.isFinite(score) || seedSet.has(noteId)) {
          continue;
        }
        const previous = best.get(noteId);
        if (previous == null || score > previous) {
          best.set(noteId, score);
        }
      }
    }

    if (best.size === 0) {
      return [];
    }
    return [...best.entries()]
      .sort((left, right) =>
        right[1] === left[1] ? left[0] - right[0] : right[1] - left[1],
      )
      .slice(0, ctx.maxCandidates)
      .map(([noteId, score]) => ({
        noteId,
        channelId: this.channelId(),
        score,
      }));
  }

  /**
   * 在线共现回退：按"点赞过同一种子的用户还点赞了什么"统计次数。
   *
   * SQL 不过滤笔记状态或可见性，最终资格由重排阶段校验；共现次数降序取满配额。
   */
  private async recallFromCooccurrence(
    seeds: number[],
    ctx: RecallContext,
  ): Promise<RecallResult[]> {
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
      .select([sql<number>`l2.note_id`.as("note_id"), sql<number>`COUNT(*)`.as("cnt")])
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
  }
}
