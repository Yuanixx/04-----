/**
 * @file like.ts
 * @brief 点赞实体类型与行映射函数。
 * @description 定义 LikeRow 及映射；点赞事实表是 like_count 列与 Redis 点赞集合的共同来源，toggle 语义由服务层维护。
 */
/**
 * 点赞实体，对应 user_like 表，复合主键 (userId, noteId)。
 * 复合主键是最终的重复点赞约束，创建时间在插入时写入。
 */
export interface Like {
  /** 点赞用户 ID（复合主键左列）。 */
  userId: number;
  /** 被赞笔记 ID（复合主键右列）；计数冗余维护在 note.like_count。 */
  noteId: number;
  /** 点赞时间，插入时写入，用于个人动态等按时间回溯。 */
  createdAt: Date;
}
