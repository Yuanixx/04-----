/**
 * @file follow.repository.ts
 * @brief 关注仓库：关注关系存在性与粉丝/关注列表查询。
 * @description existsByFollowerIdAndFolloweeId 供关注去重；关注召回经 follower_id 过滤复用本表。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, Db } from "../../db/kysely";

/**
 * 关注关系表的 Kysely 仓库（对应 Java FollowRepository）。
 * SocialService 的 toggle 配合 advisory lock 直接执行原生 SQL；
 * 本仓库提供常规关系查询能力，Admin 用户列表等聚合仍以 PostgreSQL 为事实源。
 */
@Injectable()
export class FollowRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** 判断 followerId 是否已关注 followeeId。 */
  async existsByFollowerIdAndFolloweeId(
    followerId: number,
    followeeId: number,
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("follow")
      .select("follower_id")
      .where("follower_id", "=", followerId)
      .where("followee_id", "=", followeeId)
      .executeTakeFirst();
    return row != null;
  }

  /** 统计某用户的粉丝数。 */
  async countByFolloweeId(followeeId: number): Promise<number> {
    const row = await this.db
      .selectFrom("follow")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("followee_id", "=", followeeId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** 统计某用户关注了多少人。 */
  async countByFollowerId(followerId: number): Promise<number> {
    const row = await this.db
      .selectFrom("follow")
      .select(({ fn }) => fn.countAll().as("count"))
      .where("follower_id", "=", followerId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }
}
