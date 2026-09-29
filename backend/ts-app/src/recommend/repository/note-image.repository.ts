/**
 * @file note-image.repository.ts
 * @brief 推荐侧图片仓库：候选集图片计数的批量 IN 查询。
 * @description countByNoteIdIn 返回 noteId→图片数映射，供精排特征（是否有图/图数桶）使用；与 note 模块仓库分离以保持各模块依赖面最小。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import type { NoteImage } from "../../db/db.types";
import { DB, type Db, sql } from "../../db/kysely";

export type NoteImageEntity = Selectable<NoteImage>;

/**
 * note_image 表的 Kysely 仓库。批量统计图片数供排序特征使用，避免逐候选 count 查询
 * （对应 Java NoteImageRepository 的相关方法）。
 */
@Injectable()
export class NoteImageRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 批量按 noteId 查指定状态的图片，按 sortOrder 升序。 */
  async findByNoteIdInAndStatusOrderBySortOrderAsc(
    noteIds: number[],
    status: string,
  ): Promise<NoteImageEntity[]> {
    if (noteIds.length === 0) return [];
    return this.db
      .selectFrom("note_image")
      .selectAll()
      .where("note_id", "in", noteIds)
      .where("status", "=", status)
      .orderBy("sort_order", "asc")
      .execute();
  }

  /** 返回指定笔记的图片记录数，不区分图片状态。 */
  async countByNoteId(noteId: number): Promise<number> {
    const row = await this.db
      .selectFrom("note_image")
      .select(sql<number>`count(*)::int`.as("cnt"))
      .where("note_id", "=", noteId)
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  /** 批量统计图片数，返回 [noteId, count]；pg 的 int8 计数按字符串返回，统一转 number。 */
  async countByNoteIdIn(
    noteIds: number[],
  ): Promise<{ noteId: number; count: number }[]> {
    if (noteIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("note_image")
      .select(["note_id", sql<number>`count(*)::int`.as("cnt")])
      .where("note_id", "in", noteIds)
      .groupBy("note_id")
      .execute();
    return rows.map((row) => ({
      noteId: Number(row.note_id),
      count: Number(row.cnt),
    }));
  }
}
