/**
 * @file note-image.repository.ts
 * @brief 笔记图片仓库：按笔记批量查询 UPLOADED 图片与计数。
 * @description 提供 findByNoteIdInAndStatusOrderBySortOrderAsc（批量 IN、按 sort_order 排序）与 countByNoteIdIn/countByNoteId；批量方法是特征抽取防 N+1 的关键路径，单条方法仅供特殊场景。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Insertable, Kysely } from "kysely";
import { DB, Db } from "../../db/kysely";
import type { NoteImage as NoteImageTable } from "../../db/db.types";
import type { NoteImageRow } from "../domain/note-image";

/** 批量图片计数结果，对应 Java countByNoteIdIn 返回的 [noteId, count] 行。 */
export interface NoteImageCount {
  noteId: number;
  count: number;
}

/**
 * 笔记图片表的 Kysely 仓库（对应 Java NoteImageRepository）。
 * Feed 链路批量查封面图走这里，一次把整页笔记的图片都查回来，避免 N+1；
 * 按 sortOrder 升序排好，Feed 直接取每篇笔记的第一张当封面。
 * 查询不校验笔记可见性，调用者必须先过滤目标 noteIds。
 */
@Injectable()
export class NoteImageRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  private executor(trx?: Kysely<DB>): Kysely<DB> {
    return trx ?? this.db;
  }

  /** 批量按 noteId 查指定状态的图片，按 sortOrder 升序。 */
  async findByNoteIdInAndStatusOrderBySortOrderAsc(
    noteIds: number[],
    status: string,
  ): Promise<NoteImageRow[]> {
    return this.db
      .selectFrom("note_image")
      .selectAll()
      .where("note_id", "in", noteIds)
      .where("status", "=", status)
      .orderBy("sort_order", "asc")
      .execute();
  }

  /** 该笔记的全部图片记录数，不区分图片状态。 */
  async countByNoteId(noteId: number): Promise<number> {
    const row = await this.db
      .selectFrom("note_image")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("note_id", "=", noteId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** 批量统计图片数，供排序特征避免逐候选 count 查询。 */
  async countByNoteIdIn(noteIds: number[]): Promise<NoteImageCount[]> {
    const rows = await this.db
      .selectFrom("note_image")
      .select(["note_id", ({ fn }) => fn.countAll().as("count")])
      .where("note_id", "in", noteIds)
      .groupBy("note_id")
      .execute();
    return rows.map((row) => ({
      noteId: Number(row.note_id),
      count: Number(row.count),
    }));
  }

  /** 保存图片：带 id 走更新，无 id 走插入（对应 JPA save）。 */
  async save(
    image: NoteImageRow | Insertable<NoteImageTable>,
    trx?: Kysely<DB>,
  ): Promise<NoteImageRow> {
    const q = this.executor(trx);
    const existing = image as NoteImageRow;
    if (existing.id != null) {
      const row = await q
        .updateTable("note_image")
        .set({
          url: existing.url,
          width: existing.width,
          height: existing.height,
          sort_order: existing.sort_order,
          status: existing.status,
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return row;
    }
    const row = await q
      .insertInto("note_image")
      .values(image as Insertable<NoteImageTable>)
      .returningAll()
      .executeTakeFirstOrThrow();
    return row;
  }
}
