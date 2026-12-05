/**
 * @file follow-recall.ts
 * @brief 关注召回通道：关注者近 7 天的 APPROVED+PUBLIC 笔记。
 * @description SQL 同时施加 created_at>=now-7d、status=APPROVED、visibility=PUBLIC 与 follower_id 过滤及 limit 配额；可见性边界落在数据库层而非内存过滤。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, type Db, sql } from "../../db/kysely";
import type {
  RecallChannel,
  RecallContext,
  RecallResult,
} from "./recall-channel";

/**
 * 从 PostgreSQL 关注关系读取被关注作者最近 7 天的笔记，仅保留 APPROVED + PUBLIC，
 * 并以创建时间按 168 小时尺度做指数衰减。数据库异常时该通道返回空列表。
 */
@Injectable()
export class FollowRecall implements RecallChannel {
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";
  /** 衰减时间尺度 168h：笔记满 7 天时路内分数降到约 e^-1，抑制旧内容挤占召回位。 */
  private static readonly DECAY_HOURS = 24.0 * 7.0;

  constructor(@Inject(DB) private readonly db: Db) {}

  channelId(): string {
    return "follow";
  }

  /** 仅返回 APPROVED + PUBLIC，并用 7 天时间衰减生成路内分数。 */
  async recall(ctx: RecallContext): Promise<RecallResult[]> {
    try {
      if (ctx.userId == null || ctx.userId <= 0 || ctx.maxCandidates <= 0) {
        return [];
      }
      const now = Date.now();
      // 只扫最近 7 天：更早内容即使分数未归零也几乎无曝光价值，先缩小扫描集再算衰减。
      const cutoff = new Date(now - 7 * 86400 * 1000);
      const rows = await this.db
        .selectFrom("note as n")
        .innerJoin("follow as f", "f.followee_id", "n.user_id")
        .select(["n.id", "n.created_at"])
        .where("f.follower_id", "=", ctx.userId)
        .where("n.status", "=", FollowRecall.APPROVED)
        .where("n.visibility", "=", FollowRecall.PUBLIC)
        .where("n.created_at", ">=", cutoff)
        // created_at 同秒时用 id 做次序键，保证截断 limit 的结果稳定可复现。
        .orderBy("n.created_at", "desc")
        .orderBy("n.id", "desc")
        .limit(ctx.maxCandidates)
        .execute();

      const results: RecallResult[] = [];
      for (const row of rows) {
        if (row.id == null || row.created_at == null) continue;
        const ageHours = Math.max(
          0,
          Math.trunc((now - row.created_at.getTime()) / 3600000),
        );
        const score = Math.exp(-ageHours / FollowRecall.DECAY_HOURS);
        results.push({
          noteId: Number(row.id),
          channelId: this.channelId(),
          score,
          // 这批候选的作者一定在关注列表内，供重排做 in-network 加权。
          inNetwork: true,
        });
      }
      return results;
    } catch {
      // 通道级降级：单路召回故障只损失该路候选，不允许拖垮整个推荐主流程。
      return [];
    }
  }
}
