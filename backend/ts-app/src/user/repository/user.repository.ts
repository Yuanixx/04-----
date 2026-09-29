/**
 * @file user.repository.ts
 * @brief 用户仓库：按邮箱/手机/ID 查询、FOR UPDATE 行锁与唯一性检查。
 * @description findByIdForUpdate 在事务内发出 SELECT ... FOR UPDATE（PESSIMISTIC_WRITE），是登录签发与刷新串行区的锁来源；existsByEmail/existsByPhone 支撑注册幂等。
 */
import { Inject, Injectable } from "@nestjs/common";
import {
  DB,
  sql,
  type Db,
  type Insertable,
  type Selectable,
  type Updateable,
} from "../../db/kysely";
import type { CcUser } from "../../db/db.types";
import { toUser, type User } from "../domain/user";

/** 公开资料四项社交统计（Java AuthService 的 JDBC 标量子查询结果）。 */
export interface ProfileStats {
  noteCount: number;
  followerCount: number;
  followingCount: number;
  likeReceivedCount: number;
}

interface ProfileStatsRow {
  note_count: bigint | number | string | null;
  follower_count: bigint | number | string | null;
  following_count: bigint | number | string | null;
  like_received_count: bigint | number | string | null;
}

/**
 * 用户表的 Kysely 仓库（对应 Java UserRepository + JdbcTemplate）。
 * findByEmail 是登录主路径；findByIdForUpdate 以悲观写锁锁定用户行，
 * 与管理员状态更新共享数据库串行化边界（锁必须发生在活动事务内）。
 */
@Injectable()
export class UserRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 按邮箱查用户，登录鉴权走这里，email 有唯一索引。 */
  async findByEmail(email: string): Promise<User | undefined> {
    const row = await this.db
      .selectFrom("cc_user")
      .selectAll()
      .where("email", "=", email)
      .executeTakeFirst();
    return row ? toUser(row) : undefined;
  }

  /** 按手机号查用户。 */
  async findByPhone(phone: string): Promise<User | undefined> {
    const row = await this.db
      .selectFrom("cc_user")
      .selectAll()
      .where("phone", "=", phone)
      .executeTakeFirst();
    return row ? toUser(row) : undefined;
  }

  /** 按主键集合批量查询并转换为领域实体，返回存在的行（对应 Spring Data findAllById 语义，空集合不查询）。 */
  async findAllById(ids: number[]): Promise<User[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom("cc_user")
      .selectAll()
      .where("id", "in", ids)
      .execute();
    return rows.map(toUser);
  }

  /** 按 ID 查用户（普通读，不加锁）。 */
  async findById(id: number): Promise<User | undefined> {
    const row = await this.db
      .selectFrom("cc_user")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toUser(row) : undefined;
  }

  /**
   * 以 PESSIMISTIC_WRITE 锁定用户行并复核状态（对应 Java findByIdForUpdate）。
   * 在短事务内执行 SELECT ... FOR UPDATE，锁持续到事务结束；用户不存在时返回 undefined。
   */
  async findByIdForUpdate(id: number): Promise<User | undefined> {
    const row = await this.db
      .transaction()
      .execute((trx) =>
        trx
          .selectFrom("cc_user")
          .selectAll()
          .where("id", "=", id)
          .forUpdate()
          .executeTakeFirst(),
      );
    return row ? toUser(row) : undefined;
  }

  /** 邮箱是否已注册，注册前检查避免唯一约束冲突（不能作为并发插入的唯一保护）。 */
  async existsByEmail(email: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("cc_user")
      .select("id")
      .where("email", "=", email)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** 手机号是否已注册。 */
  async existsByPhone(phone: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("cc_user")
      .select("id")
      .where("phone", "=", phone)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** 插入新用户并返回整行（对应 JpaRepository.save 的 insert 分支）。 */
  async insert(input: Insertable<CcUser>): Promise<User> {
    const row = await this.db
      .insertInto("cc_user")
      .values(input)
      .returningAll()
      .executeTakeFirstOrThrow();
    return toUser(row);
  }

  /** 按 ID 更新字段并返回整行（对应 JpaRepository.save 的 merge/update 分支）。 */
  async update(id: number, patch: Updateable<CcUser>): Promise<User> {
    const row = await this.db
      .updateTable("cc_user")
      .set(patch)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return toUser(row);
  }

  /**
   * 以四个标量子查询聚合公开资料统计（对应 Java AuthService.buildUserProfile 的 JDBC 查询）。
   * 不加锁，返回语句执行时快照；pg 的 BIGINT 计数以字符串返回，统一转 number。
   */
  async findProfileStats(userId: number): Promise<ProfileStats> {
    const { rows } = await sql<ProfileStatsRow>`
      SELECT
        (SELECT COUNT(*) FROM note n
         WHERE n.user_id = ${userId} AND n.status = 'APPROVED' AND n.visibility = 'PUBLIC') AS note_count,
        (SELECT COUNT(*) FROM follow f WHERE f.followee_id = ${userId}) AS follower_count,
        (SELECT COUNT(*) FROM follow f WHERE f.follower_id = ${userId}) AS following_count,
        (SELECT COUNT(*) FROM user_like ul
         JOIN note n ON n.id = ul.note_id
         WHERE n.user_id = ${userId} AND n.status = 'APPROVED' AND n.visibility = 'PUBLIC') AS like_received_count
    `.execute(this.db);
    const row = rows[0];
    return {
      noteCount: toLong(row?.note_count),
      followerCount: toLong(row?.follower_count),
      followingCount: toLong(row?.following_count),
      likeReceivedCount: toLong(row?.like_received_count),
    };
  }
}

/** 兼容 pg 驱动返回的不同数值类型，并将 null 统计归零（对应 Java stat()）。 */
function toLong(value: bigint | number | string | null | undefined): number {
  if (value == null) {
    return 0;
  }
  if (typeof value === "number") {
    return value;
  }
  return Number(value);
}
