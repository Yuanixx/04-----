/**
 * @file hot-recall.ts
 * @brief 热门召回通道：读取热榜 ZSet Top-N 候选。
 * @description 权重契约 hot-score-v1 由 import_common 与在线投影共享（单一事实来源）；读取 zrevrange 取 maxCandidates 条并附通道分。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseLongStrict } from "../common/parsers";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 热门召回。从 Redis 的历史兼容键 {@code rec:hot:last_24h} 读取累计热度。
 * 当前生产者没有按事件时间淘汰成员，因此该键不满足严格的 24 小时窗口语义；
 * 它仅作为无个性化热门兜底，不能用于"近 24 小时热度"指标。
 */
@Injectable()
export class HotRecall implements RecallChannel {
  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  channelId(): string {
    return "hot";
  }

  /** 按累计热度倒序取候选。Redis 无数据或读取失败时返回空列表，由其他召回通道补充。 */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      const entries = await this.redis.zrevrange(
        "rec:hot:last_24h",
        0,
        ctx.maxCandidates - 1,
        "WITHSCORES",
      );
      if (entries == null || entries.length === 0) {
        return [];
      }
      const results: RecallResult[] = [];
      for (let i = 0; i + 1 < entries.length; i += 2) {
        const member = entries[i];
        const score = entries[i + 1];
        // 循环条件已保证两项存在，守卫仅为满足 noUncheckedIndexedAccess。
        if (member == null || score == null) {
          continue;
        }
        results.push({
          noteId: parseLongStrict(member),
          channelId: this.channelId(),
          score: Math.fround(Number(score)),
        });
      }
      return results;
    } catch {
      return [];
    }
  }
}
