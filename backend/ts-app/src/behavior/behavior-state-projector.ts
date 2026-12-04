/**
 * @file behavior-state-projector.ts
 * @brief 行为状态投影器：把事件累积为 Redis 中的用户/笔记实时特征状态。
 * @description 与 baseline_data._compute_entity_stats 及 ml/scripts/pit_join.py 共享同一套计数语义（曝光/点击/like/collect/comment/share/dwell）。标签兴趣优先读持久化 NoteTag 表而非可能陈旧的 Redis legacy 标签；冷启动三级 ZSet 以创建时间毫秒为 score，供召回层统一执行 72 小时过期判断。写路径用 pipeline 批量提交。
 */
import type { ChainableCommander } from "ioredis";
import { toErrorMessage } from "../common/utils/errors";
import type { NoteTagRepository } from "../note/repository/note-tag.repository";
import type { RedisClient } from "../redis/redis.provider";
import hotScoreContract from "../recommend/feature-contracts/hot-score-v1.json";

/** 热榜分权重唯一来源：feature-contracts/hot-score-v1.json（与 Python 导入脚本共用）。 */
interface HotScoreWeights {
  like: number;
  comment: number;
  collect: number;
  share: number;
}
// satisfies 保留 JSON 推断类型并强制契约形状：删除 hot-score-v1.json 中任一权重键会直接编译失败。
const HOT_SCORE_WEIGHTS = hotScoreContract.weights satisfies HotScoreWeights;

/**
 * 维护行为消费链路拥有的 Redis 统计、兴趣、最近行为和推荐候选池投影
 * （对应 Java BehaviorStateProjector）。可单测：构造注入 RedisClient 与 NoteTagRepository。
 */
export class BehaviorStateProjector {
  private static readonly RECENT_ACTIONS_LIMIT = 50; // 最近行为列表上限，超出由 ltrim 裁剪（对应 Java 常量）
  private static readonly TAG_DECAY_FACTOR = 0.99; // 兴趣分数每次衰减因子，越早的行为影响力越弱
  private static readonly READ_NOTES_TTL_DAYS = 7; // 已读笔记集合保留天数，过期后允许同笔记再次推荐
  private static readonly COLD_START_WINDOW_HOURS = 72; // 冷启动观察窗口：超期后移出全部冷启动分层

  private readonly redis: RedisClient;
  private readonly noteTagRepository: NoteTagRepository;

  constructor(redis: RedisClient, noteTagRepository: NoteTagRepository) {
    this.redis = redis;
    this.noteTagRepository = noteTagRepository;
  }

  async updateLikeStats(noteId: number, delta: number): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.hincrby(this.statsKey(noteId), "like_count", delta);
      // 热度权重：点赞记 1 分，取消点赞扣 1 分（契约 hot-score-v1）。
      p.zincrby("rec:hot:last_24h", HOT_SCORE_WEIGHTS.like * delta, note);
    });
  }

  async updateFollowState(
    followerId: number,
    followeeId: number,
    added: boolean,
  ): Promise<void> {
    const followingKey = "user:" + followerId + ":following";
    const followersKey = "user:" + followeeId + ":followers";
    const followee = String(followeeId);
    const follower = String(followerId);
    await this.pipeline((p) => {
      if (added) {
        p.sadd(followingKey, followee);
        p.sadd(followersKey, follower);
      } else {
        p.srem(followingKey, followee);
        p.srem(followersKey, follower);
      }
    });
  }

  async recordExposure(
    userId: number,
    noteId: number,
    clicked: boolean,
  ): Promise<void> {
    const exposedKey = "user:" + userId + ":exposed";
    // 用户级曝光/点击计数：fine-v2 用户画像特征读取 user:{id}:stats 的这两个字段，
    // 与笔记级统计同一次投影写入，避免在线只读不写导致画像特征恒为 0。
    const userStatsKey = "user:" + userId + ":stats";
    await this.pipeline((p) => {
      p.hincrby(this.statsKey(noteId), "exposure_count", 1);
      p.hincrby(userStatsKey, "exposure_count", 1);
      if (clicked) {
        p.hincrby(this.statsKey(noteId), "click_count", 1);
        p.hincrby(userStatsKey, "click_count", 1);
      }
      p.sadd(exposedKey, String(noteId));
      // 已曝光集合保留 7 天，过期后同一笔记才会重新进入曝光统计（对应 Java 基线）。
      p.expire(exposedKey, 7 * 24 * 3600);
    });
  }

  async initializeNoteStats(noteId: number, approved: boolean): Promise<void> {
    const now = Date.now();
    const note = String(noteId);
    const initial: Record<string, string> = {
      exposure_count: "0",
      click_count: "0",
      like_count: "0",
      collect_count: "0",
      comment_count: "0",
      share_count: "0",
      total_dwell: "0",
      created_at: String(now),
    };
    await this.pipeline((p) => {
      p.hset(this.statsKey(noteId), initial);
      if (approved) {
        p.zadd("rec:cold:tier1", now, note);
        p.zadd("rec:hot:last_24h", 1.0, note);
      }
    });
  }

  async updateCommentStats(noteId: number, delta: number): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.hincrby(this.statsKey(noteId), "comment_count", delta);
      // 热度权重：评论记 2 分，比点赞更重（契约 hot-score-v1）。
      p.zincrby("rec:hot:last_24h", HOT_SCORE_WEIGHTS.comment * delta, note);
    });
  }

  async updateCollectStats(
    noteId: number,
    delta: number,
    added: boolean,
  ): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.hincrby(this.statsKey(noteId), "collect_count", delta);
      // 热度权重：收藏记 3 分，仅收藏时加分（契约 hot-score-v1）。
      if (added) {
        p.zincrby("rec:hot:last_24h", HOT_SCORE_WEIGHTS.collect, note);
      }
    });
  }

  async recordShare(noteId: number): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.hincrby(this.statsKey(noteId), "share_count", 1);
      // 热度权重：分享记 2 分（契约 hot-score-v1）。
      p.zincrby("rec:hot:last_24h", HOT_SCORE_WEIGHTS.share, note);
    });
  }

  async recordDwell(noteId: number, dwellSeconds: number): Promise<void> {
    await this.pipeline((p) =>
      p.hincrby(this.statsKey(noteId), "total_dwell", dwellSeconds),
    );
  }

  async addApprovedNote(noteId: number, categoryId: unknown): Promise<void> {
    const note = String(noteId);
    const now = Date.now();
    await this.pipeline((p) => {
      p.zadd("rec:cold:tier1", now, note);
      // 初始热度 1 分，随行为事件累加（与 Java 基线一致）。
      p.zadd("rec:hot:last_24h", 1.0, note);
      if (categoryId != null) {
        p.hset("note:" + noteId + ":meta", { category_id: String(categoryId) });
      }
    });
  }

  async removeIneligibleNote(noteId: number): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.zrem("rec:cold:tier1", note);
      p.zrem("rec:cold:tier2", note);
      p.zrem("rec:cold:tier3", note);
      p.zrem("rec:hot:last_24h", note);
      p.zrem("rec:cold_start:new_notes", note);
    });
  }

  /** 以持久化笔记标签为事实源衰减用户兴趣，再为当前笔记标签加一；旧部署无标签时回退 Redis。 */
  async decayAndUpdateUserTags(userId: number, noteId: number): Promise<void> {
    if (userId == null || noteId == null) {
      throw new Error("userId and noteId are required for tag interests");
    }
    const tagKey = "user:" + userId + ":tag_interests";
    const tags = await this.findNoteTags(noteId);
    const existing = await this.redis.zrange(tagKey, 0, "-1", "WITHSCORES");
    await this.decayExistingTagScores(tagKey, existing);

    for (const tag of tags) {
      if (tag != null && tag.trim().length > 0) {
        await this.redis.zincrby(tagKey, 1.0, tag.trim());
      }
    }
  }

  private async findNoteTags(noteId: number): Promise<string[]> {
    const tags = await this.noteTagRepository.findTagsByNoteId(noteId);
    if (tags != null && tags.length > 0) {
      return tags;
    }
    // 兼容旧部署：持久标签为空时读取历史 Redis hash，迁移完成后可移除此回退。
    const cached = await this.redis.hget("note:" + noteId + ":tags", "tags");
    if (cached == null) {
      return [];
    }
    return String(cached)
      .split(",")
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }

  /**
   * 以 0.99 衰减既有标签分数，衰减后低于 0.01 的标签移除（对应 Java decayExistingTagScores）。
   * ioredis WITHSCORES 返回扁平数组 [member, score, ...]，逐对读取。
   */
  private async decayExistingTagScores(
    tagKey: string,
    existing: string[],
  ): Promise<void> {
    if (existing == null || existing.length === 0) {
      return;
    }
    for (let i = 0; i + 1 < existing.length; i += 2) {
      const member = existing[i];
      const scoreStr = existing[i + 1];
      if (member == null || scoreStr == null) {
        continue;
      }
      const score = Number(scoreStr);
      if (Number.isNaN(score)) {
        continue;
      }
      const decayed = score * BehaviorStateProjector.TAG_DECAY_FACTOR;
      // 分数衰减到 0.01 以下视为可忽略，直接移除，避免残留碎片标签（与 Java 基线一致）。
      if (decayed < 0.01) {
        await this.redis.zrem(tagKey, member);
      } else {
        await this.redis.zadd(tagKey, decayed, member);
      }
    }
  }

  /** 最近行为是尽力更新的画像缓存，失败不会阻止权威行为事实落库和消息确认。 */
  async addToRecentActions(userId: number, noteId: number): Promise<void> {
    if (userId == null || noteId == null) {
      return;
    }
    try {
      const actionsKey = "user:" + userId + ":recent_actions";
      const categoriesKey = "user:" + userId + ":recent_cats";
      const readKey = "user:" + userId + ":read_notes";
      const note = String(noteId);
      await this.pipeline((p) => {
        p.lpush(actionsKey, note);
        p.ltrim(actionsKey, 0, BehaviorStateProjector.RECENT_ACTIONS_LIMIT - 1);
        p.sadd(readKey, note);
        p.expire(
          readKey,
          BehaviorStateProjector.READ_NOTES_TTL_DAYS * 24 * 3600,
        );
      });

      const categoryId = await this.redis.hget(
        "note:" + noteId + ":meta",
        "category_id",
      );
      if (categoryId != null) {
        await this.pipeline((p) => {
          p.lpush(categoriesKey, categoryId);
          p.ltrim(
            categoriesKey,
            0,
            BehaviorStateProjector.RECENT_ACTIONS_LIMIT - 1,
          );
        });
      }
    } catch (e) {
      console.debug("addToRecentActions failed:", toErrorMessage(e));
    }
  }

  /** 冷启动分层是尽力优化路径，异常不会改变主行为事实与消息确认结果。 */
  async updateColdStartTier(noteId: number): Promise<void> {
    try {
      const stats = await this.redis.hgetall(this.statsKey(noteId));
      const exposure = parseDouble(stats["exposure_count"]);
      const click = parseDouble(stats["click_count"]);
      const ctr = exposure > 0 ? click / exposure : 0.0;
      const createdAtValue = stats["created_at"];
      const createdAt =
        createdAtValue != null ? toLongOrNow(createdAtValue) : Date.now();
      const ageMillis = Date.now() - createdAt;
      if (
        ageMillis >
        BehaviorStateProjector.COLD_START_WINDOW_HOURS * 60 * 60 * 1000
      ) {
        await this.removeColdStartTiers(noteId);
        return;
      }
      await this.updateActiveColdStartTier(noteId, exposure, ctr, createdAt);
    } catch (e) {
      console.debug(
        "updateColdStartTier failed noteId=" + noteId + ":",
        toErrorMessage(e),
      );
    }
  }

  private async updateActiveColdStartTier(
    noteId: number,
    exposure: number,
    ctr: number,
    createdAt: number,
  ): Promise<void> {
    const note = String(noteId);
    // tier3 值决定降级到 tier2 时是否清理旧成员；tier1/tier2 的 score 读取结果未被使用，无需读取。
    const tier3Score = await this.redis.zscore("rec:cold:tier3", note);

    if (exposure >= 1000 && ctr > 0.12) {
      // 冷启动分层规则（与 Java 基线一致）：曝光过千且 CTR>12% 视为热门候选，升入 tier3。
      await this.promoteToTier3(note, createdAt);
    } else if (exposure >= 100 && ctr > 0.1) {
      // 曝光过百且 CTR>10% 升入 tier2；若原在 tier3 且曝光回落，同步清理 tier3 成员。
      await this.promoteToTier2(note, createdAt, tier3Score != null, exposure);
    } else if (ctr < 0.05 && exposure >= 100) {
      // CTR<5% 且曝光过百视为低质内容，直接移出全部冷启动分层。
      await this.removeColdStartTiers(noteId);
    }
  }

  private async promoteToTier3(note: string, score: number): Promise<void> {
    await this.pipeline((p) => {
      p.zrem("rec:cold:tier1", note);
      p.zrem("rec:cold:tier2", note);
      p.zadd("rec:cold:tier3", score, note);
    });
  }

  private async promoteToTier2(
    note: string,
    score: number,
    inTier3: boolean,
    exposure: number,
  ): Promise<void> {
    await this.pipeline((p) => {
      p.zrem("rec:cold:tier1", note);
      p.zadd("rec:cold:tier2", score, note);
      if (inTier3 && exposure < 1000) {
        p.zrem("rec:cold:tier3", note);
      }
    });
  }

  private async removeColdStartTiers(noteId: number): Promise<void> {
    const note = String(noteId);
    await this.pipeline((p) => {
      p.zrem("rec:cold:tier1", note);
      p.zrem("rec:cold:tier2", note);
      p.zrem("rec:cold:tier3", note);
    });
  }

  private statsKey(noteId: number): string {
    return "note:" + noteId + ":stats";
  }

  /** Redis pipeline 只减少往返，不提供事务原子性；命令异常必须交回主 DLQ 流程。 */
  private async pipeline(
    action: (p: ChainableCommander) => void,
  ): Promise<void> {
    try {
      const p = this.redis.pipeline();
      action(p);
      await p.exec();
    } catch (e) {
      throw new Error("Redis pipeline failed", { cause: e });
    }
  }
}

/** 数值容错：null 或缺省按 0 处理，字符串解析失败按 0 处理（对应 Java parseDouble）。 */
function parseDouble(value: string | undefined): number {
  if (value == null) {
    return 0.0;
  }
  const parsed = Number(value);
  return Number.isNaN(parsed) ? 0.0 : parsed;
}

/**
 * created_at 数值化；无效值回退为当前时间（对应 Java toLong 的调用点语义，
 * 与 Java 直接抛错导致整段冷启动更新中止的差异见完成报告）。
 */
function toLongOrNow(value: string): number {
  const parsed = Number(value);
  return Number.isNaN(parsed) ? Date.now() : Math.trunc(parsed);
}
