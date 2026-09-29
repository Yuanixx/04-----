/**
 * @file comment.repository.ts
 * @brief 评论仓库：顶层评论分页、根评论下的回复序列与计数。
 * @description findByNoteIdAndParentIdIsNullAndStatusOrderByCreatedAtDesc（顶层分页）与 findByRootIdAndStatusOrderByCreatedAtAsc（回复正序）；仅 VISIBLE 参与查询结果。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import { DB, Db } from "../../db/kysely";
import type { Comment as CommentTable } from "../../db/db.types";
import type { Comment, NewComment } from "../domain/comment";

/**
 * 评论表的 Kysely 仓库（对应 Java CommentRepository）。
 * SocialService 通过本仓库增删查评论，Feed 链路用 countByNoteIdInAndStatus 批量补齐页面计数。
 * 删除采用软删除（status=DELETED），所有面向展示的查询必须显式传入 VISIBLE。
 */
@Injectable()
export class CommentRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 按主键查询，返回空值时不区分不存在与已删除。 */
  async findById(id: number): Promise<Comment | undefined> {
    const row = await this.db
      .selectFrom("comment")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toComment(row) : undefined;
  }

  /** 按笔记分页查顶层评论（parentId 为空），按创建时间倒序；page 为 0 基页码（Spring PageRequest 语义）。 */
  async findByNoteIdAndParentIdIsNullAndStatusOrderByCreatedAtDesc(
    noteId: number,
    status: string,
    page: number,
    size: number,
  ): Promise<Comment[]> {
    const rows = await this.db
      .selectFrom("comment")
      .selectAll()
      .where("note_id", "=", noteId)
      .where("parent_id", "is", null)
      .where("status", "=", status)
      .orderBy("created_at", "desc")
      .limit(size)
      .offset(page * size)
      .execute();
    return rows.map(toComment);
  }

  /** 按根评论 ID 查所有回复，按创建时间正序（最早的在前）。 */
  async findByRootIdAndStatusOrderByCreatedAtAsc(
    rootId: number,
    status: string,
  ): Promise<Comment[]> {
    const rows = await this.db
      .selectFrom("comment")
      .selectAll()
      .where("root_id", "=", rootId)
      .where("status", "=", status)
      .orderBy("created_at", "asc")
      .execute();
    return rows.map(toComment);
  }

  /** 统计某篇笔记的指定状态评论数。 */
  async countByNoteIdAndStatus(
    noteId: number,
    status: string,
  ): Promise<number> {
    const row = await this.db
      .selectFrom("comment")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("note_id", "=", noteId)
      .where("status", "=", status)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /**
   * 批量统计每篇笔记的指定状态评论数，返回 noteId→count（对应 Java countByNoteIdInAndStatus 的 [noteId, count] 行）。
   * Feed 链路按页聚合并行查，避免逐条 countByNoteIdAndStatus 的 N+1。
   */
  async countByNoteIdInAndStatus(
    noteIds: number[],
    status: string,
  ): Promise<Map<number, number>> {
    if (noteIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom("comment")
      .select("note_id")
      .select((eb) => eb.fn.countAll().as("count"))
      .where("note_id", "in", noteIds)
      .where("status", "=", status)
      .groupBy("note_id")
      .execute();
    const counts = new Map<number, number>();
    for (const row of rows) {
      counts.set(row.note_id, Number(row.count));
    }
    return counts;
  }

  /** 插入评论并返回完整实体；时间戳与 Java @PrePersist 一致，插入时同时初始化。 */
  async save(comment: NewComment): Promise<Comment> {
    const now = new Date();
    const row = await this.db
      .insertInto("comment")
      .values({
        note_id: comment.noteId,
        user_id: comment.userId,
        content: comment.content,
        parent_id: comment.parentId,
        root_id: comment.rootId,
        status: comment.status,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toComment(row);
  }

  /** 软删除：将评论状态置为 DELETED 并刷新 updated_at（对应 Java deleteComment 的实体 save）。 */
  async update(comment: Pick<Comment, "id">): Promise<void> {
    await this.db
      .updateTable("comment")
      .set({ status: "DELETED", updated_at: new Date() })
      .where("id", "=", comment.id)
      .execute();
  }
}

function toComment(row: Selectable<CommentTable>): Comment {
  return {
    id: row.id,
    noteId: row.note_id,
    userId: row.user_id,
    content: row.content,
    parentId: row.parent_id,
    rootId: row.root_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
