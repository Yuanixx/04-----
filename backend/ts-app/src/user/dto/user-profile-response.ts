/**
 * @file user-profile-response.ts
 * @brief 用户资料响应 DTO：基础资料 + 四项聚合统计。
 * @description noteCount/followerCount/followingCount/likeReceivedCount 来自 findProfileStats 聚合；不含 email/password 等隐私字段。
 */
import type { User } from "../domain/user";

/**
 * 用户资料响应（移植自 Java UserProfileResponse.java）。
 * 排除联系方式和密码哈希，可用于匿名资料接口；计数是查询时快照。
 */
export interface UserProfileResponse {
  id: number;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  gender: string | null;
  role: string;
  status: string;
  noteCount: number;
  followerCount: number;
  followingCount: number;
  likeReceivedCount: number;
  createdAt: Date;
}

/** 从 User 实体和统计计数构造响应，仅含公开字段。 */
export function from(
  user: User,
  noteCount: number,
  followerCount: number,
  followingCount: number,
  likeReceivedCount: number,
): UserProfileResponse {
  return {
    id: user.id,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
    bio: user.bio,
    gender: user.gender,
    role: user.role,
    status: user.status,
    noteCount,
    followerCount,
    followingCount,
    likeReceivedCount,
    createdAt: user.createdAt,
  };
}
