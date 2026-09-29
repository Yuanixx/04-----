/**
 * @file explore-recall.ts
 * @brief 探索召回通道：从冷启动 tier1 ZSet 读取最新合格成员。
 * @description 以 zrevrangebyscore (+inf → 最旧合格线) 从高分端读取 2*maxCandidates 窗口，保证跳过过期成员后仍有新鲜候选；score 即创建时间毫秒，72 小时过期判断统一在读取侧执行。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseDoubleStrict, parseLongStrict } from "../common/parsers";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 从 {@code rec:cold:tier1} 读取分数被解释为创建时间毫秒的成员，筛选 72 小时内且
 * 累计点击少于 100 的候选。该通道不查询数据库可见性，最终资格由重排阶段再次校验；
 * Redis/解析失败时返回空列表。
 */
@Injectable()
export class ExploreRecall implements RecallChannel {
  private static readonly COLD_TIER1 = "rec:cold:tier1";
  private static readonly EXPIRE_HOURS = 72;
  private static readonly CLICK_THRESHOLD = 100;
  private static readonly EXPOSURE_MIN_FOR_CTR = 10;

  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  channelId(): string {
    return "explore";
  }

  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      if (ctx.maxCandidates <= 0) return [];
      const now = Date.now();
      const cutoff = now - ExploreRecall.EXPIRE_HOURS * 3600 * 1000;
      const entries = await this.redis.zrevrangebyscore(
        ExploreRecall.COLD_TIER1,
        "+inf",
        cutoff,
        "WITHSCORES",
        "LIMIT",
        0,
        // 多取 2 倍候选，吸收 CTR 过滤损耗后再截断到上限（与 Java 基线一致）。
        ctx.maxCandidates * 2,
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
        const createMs = Math.trunc(Number(score));
        if (createMs < cutoff) continue;
        const noteId = parseLongStrict(member);

        const statsKey = "note:" + noteId + ":stats";
        const clickRaw = await this.redis.hget(statsKey, "click_count");
        const clicks = parseDoubleStrict(
          clickRaw != null ? String(clickRaw) : "0",
        );
        if (clicks >= ExploreRecall.CLICK_THRESHOLD) continue;

        let ctr = 0.0;
        const expRaw = await this.redis.hget(statsKey, "exposure_count");
        const exposure = parseDoubleStrict(
          expRaw != null ? String(expRaw) : "0",
        );
        if (exposure > ExploreRecall.EXPOSURE_MIN_FOR_CTR)
          ctr = clicks / exposure;

        const recency = Math.max(
          0.0,
          1.0 - (now - createMs) / (ExploreRecall.EXPIRE_HOURS * 3600 * 1000),
        );
        // 探索通道倾向近期内容：CTR 占 0.6、新鲜度占 0.4，权重与 Java 基线一致。
        const finalScore = ctr * 0.6 + recency * 0.4;
        results.push({
          noteId,
          channelId: this.channelId(),
          score: finalScore,
        });
      }

      results.sort((a, b) => b.score - a.score);
      return results.slice(0, ctx.maxCandidates);
    } catch {
      return [];
    }
  }
}
