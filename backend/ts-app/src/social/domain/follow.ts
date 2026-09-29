/**
 * @file follow.ts
 * @brief 关注实体类型与行映射函数。
 * @description 定义 FollowRow 及映射；(follower_id, followee_id) 唯一约束防重复关注，粉丝/关注计数由聚合查询维护。
 */
/**
 * 关注关系实体，对应 follow 表，复合主键 (followerId, followeeId)。
 * followerId 是关注的人，followeeId 是被关注的人。
 * 推荐召回与 feed 以 followerId 反查关注集，再取被关注者的可见笔记。
 */
export interface Follow {
  /** 关注发起方（粉丝）的用户 ID。 */
  followerId: number;
  /** 被关注方（内容作者）的用户 ID。 */
  followeeId: number;
  /** 关注发生时间；重复关注以复合主键在数据库层拦截。 */
  createdAt: Date;
}
