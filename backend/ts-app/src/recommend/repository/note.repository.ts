/**
 * @file note.repository.ts
 * @brief 推荐侧笔记仓库：候选快照批量读取与运营位单查。
 * @description findAllById 批量取候选快照供重排资格门禁；findById 供运营插针校验真实存在且可推荐。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import type { Note } from "../../db/db.types";
import { DB, type Db } from "../../db/kysely";

export type NoteEntity = Selectable<Note>;

/**
 * note 表的 Kysely 仓库。面向匿名用户的链路必须使用同时限定状态和可见性的查询；
 * 本模块只实现推荐链路需要的读取方法（对应 Java NoteRepository 的相关方法）。
 */
@Injectable()
export class NoteRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 批量按主键读取笔记；输入为空或全部缺失时返回空数组。 */
  async findAllById(noteIds: number[]): Promise<NoteEntity[]> {
    if (noteIds.length === 0) return [];
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("id", "in", noteIds)
      .execute();
  }

  /** 按主键读取单篇笔记，缺失时返回 null。 */
  async findById(noteId: number): Promise<NoteEntity | null> {
    const row = await this.db
      .selectFrom("note")
      .selectAll()
      .where("id", "=", noteId)
      .executeTakeFirst();
    return row ?? null;
  }

  /** 查询适合作为推荐兜底的最近公开笔记，最多 30 条按创建时间倒序。 */
  async findTop30ByStatusAndVisibilityOrderByCreatedAtDesc(
    status: string,
    visibility: string,
  ): Promise<NoteEntity[]> {
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("status", "=", status)
      .where("visibility", "=", visibility)
      .orderBy("created_at", "desc")
      .limit(30)
      .execute();
  }
}
