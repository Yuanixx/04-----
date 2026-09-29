/**
 * @file note-tag.repository.ts
 * @brief 笔记标签仓库：批量 IN 查询与单笔记标签读取。
 * @description findByNoteIdIn 供排序特征批量加载；findTagsByNoteId 供行为投影写入兴趣标签——标签兴趣的事实来源是本表而非 Redis legacy 键。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Insertable, Kysely } from "kysely";
import { DB, Db } from "../../db/kysely";
import type { NoteTag as NoteTagTable } from "../../db/db.types";
import type { NoteTagRow } from "../domain/note-tag";

/**
 * 笔记标签表的 Kysely 仓库（对应 Java NoteTagRepository）。
 * 发布笔记时存标签、搜索索引消费标签都走这里。
 * 仓库不检查笔记可见性，公开调用前必须由服务层完成门禁。
 */
@Injectable()
export class NoteTagRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  private executor(trx?: Kysely<DB>): Kysely<DB> {
    return trx ?? this.db;
  }

  /** 查某篇笔记的全部标签。 */
  async findByNoteId(noteId: number): Promise<NoteTagRow[]> {
    return this.db
      .selectFrom("note_tag")
      .selectAll()
      .where("note_id", "=", noteId)
      .execute();
  }

  /** 批量读取候选标签，调用方按 noteId 分组。 */
  async findByNoteIdIn(noteIds: number[]): Promise<NoteTagRow[]> {
    return this.db
      .selectFrom("note_tag")
      .selectAll()
      .where("note_id", "in", noteIds)
      .execute();
  }

  /** 指定笔记的标签关联数。 */
  async countByNoteId(noteId: number): Promise<number> {
    const row = await this.db
      .selectFrom("note_tag")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("note_id", "=", noteId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** 将标签实体投影为字符串列表，保持仓库返回顺序且不触发额外写入。 */
  async findTagsByNoteId(noteId: number): Promise<string[]> {
    const tags = await this.findByNoteId(noteId);
    return tags.map((tag) => tag.tag);
  }

  /** 保存标签关联（复合主键冲突由数据库约束最终裁决）。 */
  async save(
    tag: Insertable<NoteTagTable>,
    trx?: Kysely<DB>,
  ): Promise<NoteTagRow> {
    const row = await this.executor(trx)
      .insertInto("note_tag")
      .values(tag)
      .returningAll()
      .executeTakeFirstOrThrow();
    return row;
  }
}
