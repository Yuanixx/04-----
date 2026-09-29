/**
 * @file new-note-recall.ts
 * @brief 新笔记召回通道：冷启动 tier2/3 层级的新鲜内容候选。
 * @description 按层级 ZSet（score=创建毫秒）读取新鲜合格笔记，配合曝光量门槛做层级晋级；与 explore-recall 共享过期判断口径。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseDoubleTolerant, parseLongStrict } from "../common/parsers";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 从 Redis 冷启动分层集合中召回近 72 小时的新笔记。
 *
 * <p>每层集合的分值约定为笔记创建时间的毫秒时间戳，附加统计哈希 {@code note:{id}:stats}
 * 提供曝光量与点击量。通道按层级配额读取、跨层去重，再以时效性和 CTR 的加权分数统一排序。
 * Redis 读取、成员解析或单条统计异常均被限制在本通道内：方法返回已收集结果或空列表，
 * 不把基础设施故障传播给召回编排器。
 */
@Injectable()
export class NewNoteRecall implements RecallChannel {
  private static readonly TIER1_KEY = "rec:cold:tier1";
  private static readonly TIER2_KEY = "rec:cold:tier2";
  private static readonly TIER3_KEY = "rec:cold:tier3";
  private static readonly EXPIRE_HOURS = 72;

  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  channelId(): string {
    return "new_note";
  }

  /** 为当前用户生成新内容候选。用户标识仅用于日志关联，不参与分层筛选。 */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      const now = Date.now();
      const results: RecallResult[] = [];
      const seen = new Set<number>();

      await this.collectTier(
        NewNoteRecall.TIER1_KEY,
        30,
        now,
        1.0,
        0.0,
        results,
        seen,
      );
      await this.collectTier(
        NewNoteRecall.TIER2_KEY,
        15,
        now,
        0.8,
        0.2,
        results,
        seen,
      );
      await this.collectTier(
        NewNoteRecall.TIER3_KEY,
        5,
        now,
        0.6,
        0.4,
        results,
        seen,
      );

      results.sort((a, b) => b.score - a.score);
      return results.slice(0, ctx.maxCandidates);
    } catch {
      return [];
    }
  }

  /**
   * 读取单个 Redis ZSET 层级并把合法候选合并到共享结果集。过期成员会在读取过程中从集合移除；
   * {@code seen} 同时承担跨层去重状态，因而此方法会修改 {@code results} 与 {@code seen}。
   */
  private async collectTier(
    key: string,
    limit: number,
    now: number,
    recencyWeight: number,
    ctrWeight: number,
    results: RecallResult[],
    seen: Set<number>,
  ): Promise<void> {
    try {
      const entries = await this.redis.zrevrange(
        key,
        0,
        limit * 2 - 1,
        "WITHSCORES",
      );
      if (entries == null || entries.length === 0) return;

      let added = 0;
      for (let i = 0; i + 1 < entries.length; i += 2) {
        if (added >= limit) break;
        const noteIdStr = entries[i];
        const memberScore = entries[i + 1];
        if (noteIdStr == null) continue;

        let noteId: number;
        try {
          noteId = parseLongStrict(noteIdStr);
        } catch {
          continue;
        }
        if (seen.has(noteId)) continue;

        try {
          const stats = await this.redis.hgetall("note:" + noteId + ":stats");
          const createdAtMs = memberScore != null ? Number(memberScore) : now;

          const ageHours = Math.max(
            0,
            Math.trunc((now - Math.trunc(createdAtMs)) / 3600000),
          );
          if (ageHours > NewNoteRecall.EXPIRE_HOURS) {
            await this.redis.zrem(key, noteIdStr);
            continue;
          }
          const recency = Math.max(
            0.0,
            1.0 - ageHours / NewNoteRecall.EXPIRE_HOURS,
          );

          const exposure = parseDoubleTolerant(stats?.["exposure_count"]);
          const click = parseDoubleTolerant(stats?.["click_count"]);
          const ctr = exposure > 0 ? click / exposure : 0.05;

          const score = recencyWeight * recency + ctrWeight * ctr;
          results.push({
            noteId,
            channelId: this.channelId(),
            score: Math.fround(score),
          });
          seen.add(noteId);
          added++;
        } catch {
          // 单条统计异常不影响整层。
        }
      }
    } catch {
      // 单层读取失败不影响其他层级。
    }
  }
}
