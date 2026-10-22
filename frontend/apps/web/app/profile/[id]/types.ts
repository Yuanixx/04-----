/**
 * @file types.ts
 * @brief 个人主页共享类型：视图模型与组件 props 声明。
 * @description 集中页面内部契约防止多文件声明漂移；与 API 层类型解耦。
 */
export interface ProfileStats {
  noteCount: number;
  followerCount: number;
  followingCount: number;
  likeReceivedCount: number;
}

/** 页面消费的公开资料快照，不包含邮箱、token 等敏感字段。 */
export interface UserProfile {
  id: number;
  nickname: string;
  bio: string;
  avatarUrl: string;
  gender: "MALE" | "FEMALE" | "OTHER" | "UNKNOWN";
  stats: ProfileStats;
  createdAt: string;
  status: "ACTIVE" | "BANNED";
}

export interface ProfileNote {
  id: number;
  title: string;
  likes: number;
  category: string;
}

export type ProfileTabKey = "notes" | "likes" | "collections";

export interface ProfileTab {
  key: ProfileTabKey;
  label: string;
}

export interface ProfileDraft {
  nickname: string;
  bio: string;
  gender: UserProfile["gender"];
}

export type UpdateProfile = (
  update: (current: UserProfile | null) => UserProfile | null,
) => void;
