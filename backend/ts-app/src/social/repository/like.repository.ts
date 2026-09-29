/**
 * @file like.repository.ts
 * @brief 点赞仓库：点赞事实的存在性查询与批量计数。
 * @description countByNoteIdIn 批量计数供 Feed 装配防 N+1；存在性检查支撑 toggle 幂等判定。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, Db } from "../../db/kysely";

/**
 * 点赞表的 Kysely 仓库（对应 Java LikeRepository）。
 * SocialService 的 toggle 与单篇计数为配合 PostgreSQL advisory lock 直接执行原生 SQL；
 * 本仓库方法都以 PostgreSQL 为事实源，不读取或修复 Redis 点赞缓存。
 */
@Injectable()
export class LikeRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 判断用户是否已点赞某篇笔记。 */
  async existsByUserIdAndNoteId(
    userId: number,
    noteId: number,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("user_like")
      .select("user_id")
      .where("user_id", "=", userId)
      .where("note_id", "=", noteId)
      .executeTakeFirst();
    return row != null;
  }

  /** 统计某篇笔记的点赞数。 */
  async countByNoteId(noteId: number): Promise<number> {
    const row = await this.db
      .selectFrom("user_like")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("note_id", "=", noteId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /**
   * 批量统计每篇笔记的点赞数，返回 noteId→count（对应 Java countByNoteIdIn 的 [noteId, count] 行）。
   * Feed / 排序链路按页聚合并行查，避免逐条 countByNoteId 的 N+1。
   */
  async countByNoteIdIn(noteIds: number[]): Promise<Map<number, number>> {
    if (noteIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom("user_like")
      .select("note_id")
      .select((eb) => eb.fn.countAll().as("count"))
      .where("note_id", "in", noteIds)
      .groupBy("note_id")
      .execute();
    const counts = new Map<number, number>();
    for (const row of rows) {
      counts.set(row.note_id, Number(row.count));
    }
    return counts;
  }
}
