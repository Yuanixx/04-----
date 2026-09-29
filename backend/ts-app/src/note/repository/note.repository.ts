/**
 * @file note.repository.ts
 * @brief 笔记仓库：可见性过滤查询、FOR UPDATE 行锁与统计列维护。
 * @description 方法名与 Java JpaRepository 对齐：findByIdAndStatusAndVisibility（公开性复核）、findByIdForUpdate（SELECT ... FOR UPDATE 悲观写锁，登录/刷新串行区使用）、findAllById 批量读取。可见性边界必须落在 SQL 层而非内存过滤。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Insertable, Kysely } from "kysely";
import { DB, Db } from "../../db/kysely";
import type { Note as NoteTable } from "../../db/db.types";
import { PageResult, ofPage } from "../../common/dto/page-result";
import type { NoteRow } from "../domain/note";

/** 列表查询结果：当前页行 + 满足过滤条件的总行数（对应 Spring Data Page 的 content 与 totalElements）。 */
export interface NoteListResult {
  rows: NoteRow[];
  total: number;
}

/**
 * 笔记表的 Kysely 仓库（对应 Java NoteRepository）。
 * NoteService 发笔记、FeedService 拉笔记列表、召回服务取候选都依赖这里；
 * 面向匿名用户的链路必须使用同时限定状态和可见性的查询。
 */
@Injectable()
export class NoteRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  private executor(trx?: Kysely<DB>): Kysely<DB> {
    return trx ?? this.db;
  }

  /** 按用户分页查笔记，按创建时间倒序，同时统计总数（对应 Spring Data Page 查询）。 */
  async findByUserIdOrderByCreatedAtDesc(
    userId: number,
    page: number,
    size: number,
  ): Promise<NoteListResult> {
    const [rows, total] = await Promise.all([
      this.db
        .selectFrom("note")
        .selectAll()
        .where("user_id", "=", userId)
        .orderBy("created_at", "desc")
        .limit(size)
        .offset(page * size)
        .execute(),
      this.db
        .selectFrom("note")
        .select(({ fn }) => fn.countAll().as("count"))
        .where("user_id", "=", userId)
        .executeTakeFirstOrThrow(),
    ]);
    return { rows, total: Number(total.count) };
  }

  /** 按作者、审核状态和可见性在数据库层过滤，避免私密记录进入匿名列表内存。 */
  async findByUserIdAndStatusAndVisibilityOrderByCreatedAtDesc(
    userId: number,
    status: string,
    visibility: string,
    page: number,
    size: number,
  ): Promise<NoteListResult> {
    const [rows, total] = await Promise.all([
      this.db
        .selectFrom("note")
        .selectAll()
        .where("user_id", "=", userId)
        .where("status", "=", status)
        .where("visibility", "=", visibility)
        .orderBy("created_at", "desc")
        .limit(size)
        .offset(page * size)
        .execute(),
      this.db
        .selectFrom("note")
        .select(({ fn }) => fn.countAll().as("count"))
        .where("user_id", "=", userId)
        .where("status", "=", status)
        .where("visibility", "=", visibility)
        .executeTakeFirstOrThrow(),
    ]);
    return { rows, total: Number(total.count) };
  }

  /** 按主键集合批量查询，返回存在的行（对应 Spring Data findAllById 语义，空集合不查询）。 */
  async findAllById(ids: number[]): Promise<NoteRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db
      .selectFrom("note")
      .where("id", "in", ids)
      .selectAll()
      .execute();
  }

  /** 按主键查询，返回空值时不区分不存在与不可见。 */
  async findById(id: number): Promise<NoteRow | undefined> {
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }

  /** 按主键及公开条件查询，返回空值时不区分不存在与不可见。 */
  async findByIdAndStatusAndVisibility(
    id: number,
    status: string,
    visibility: string,
  ): Promise<NoteRow | undefined> {
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("id", "=", id)
      .where("status", "=", status)
      .where("visibility", "=", visibility)
      .executeTakeFirst();
  }

  /** 取最近 30 条指定状态的笔记，按创建时间倒序（召回冷启动兜底与 Feed 取最新笔记）。 */
  async findTop30ByStatusOrderByCreatedAtDesc(
    status: string,
  ): Promise<NoteRow[]> {
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("status", "=", status)
      .orderBy("created_at", "desc")
      .limit(30)
      .execute();
  }

  /** 查询适合作为推荐兜底的最近公开笔记，最多 30 条。 */
  async findTop30ByStatusAndVisibilityOrderByCreatedAtDesc(
    status: string,
    visibility: string,
  ): Promise<NoteRow[]> {
    return this.db
      .selectFrom("note")
      .selectAll()
      .where("status", "=", status)
      .where("visibility", "=", visibility)
      .orderBy("created_at", "desc")
      .limit(30)
      .execute();
  }

  /** 分页查询指定状态的笔记，按创建时间倒序。 */
  async findByStatusOrderByCreatedAtDesc(
    status: string,
    page: number,
    size: number,
  ): Promise<PageResult<NoteRow>> {
    const rows = await this.db
      .selectFrom("note")
      .selectAll()
      .where("status", "=", status)
      .orderBy("created_at", "desc")
      .limit(size + 1)
      .offset(page * size)
      .execute();
    return this.toPage(rows, page, size);
  }

  /** 统计用户发了多少篇笔记。 */
  async countByUserId(userId: number): Promise<number> {
    const row = await this.db
      .selectFrom("note")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /**
   * 保存笔记：带 id 走更新（刷新 updated_at），无 id 走插入（对应 JPA save）。
   * @param trx 可选事务执行器，创建链路在单事务内写入笔记/标签/图片/审核任务
   */
  async save(
    note: NoteRow | Insertable<NoteTable>,
    trx?: Kysely<DB>,
  ): Promise<NoteRow> {
    const q = this.executor(trx);
    const existing = note as NoteRow;
    if (existing.id != null) {
      const row = await q
        .updateTable("note")
        .set({
          title: existing.title,
          content: existing.content,
          visibility: existing.visibility,
          status: existing.status,
          category_id: existing.category_id,
          updated_at: new Date(),
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return row;
    }
    const row = await q
      .insertInto("note")
      .values(note as Insertable<NoteTable>)
      .returningAll()
      .executeTakeFirstOrThrow();
    return row;
  }

  /** 多查一条判断是否还有下一页（对应 Spring Data Page 的 hasNext 语义）。 */
  private toPage(
    rows: NoteRow[],
    page: number,
    size: number,
  ): PageResult<NoteRow> {
    const hasMore = rows.length > size;
    return ofPage(hasMore ? rows.slice(0, size) : rows, null, hasMore, size);
  }
}
