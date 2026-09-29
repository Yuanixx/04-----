/**
 * @file note-tag.repository.ts
 * @brief 推荐侧标签仓库：候选集标签的批量 IN 查询。
 * @description findByNoteIdIn 一次取回全部候选标签，喂给 MMR 多样性选择与身份交叉哈希；禁止逐条查询（N+1 有测试守护）。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import type { NoteTag } from "../../db/db.types";
import { DB, type Db } from "../../db/kysely";

export type NoteTagEntity = Selectable<NoteTag>;

/**
 * note_tag 表的 Kysely 仓库。仓库不检查笔记可见性，公开调用前必须由服务层完成门禁；
 * 批量读取候选标签供特征抽取使用（对应 Java NoteTagRepository 的相关方法）。
 */
@Injectable()
export class NoteTagRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 查某篇笔记的全部标签。 */
  async findByNoteId(noteId: number): Promise<NoteTagEntity[]> {
    return this.db
      .selectFrom("note_tag")
      .selectAll()
      .where("note_id", "=", noteId)
      .execute();
  }

  /** 批量读取候选标签，调用方按 noteId 分组。 */
  async findByNoteIdIn(noteIds: number[]): Promise<NoteTagEntity[]> {
    if (noteIds.length === 0) return [];
    return this.db
      .selectFrom("note_tag")
      .selectAll()
      .where("note_id", "in", noteIds)
      .execute();
  }

  /** 返回标签文本列表，保持仓库返回顺序。 */
  async findTagsByNoteId(noteId: number): Promise<string[]> {
    const rows = await this.findByNoteId(noteId);
    return rows.map((row) => row.tag);
  }
}
