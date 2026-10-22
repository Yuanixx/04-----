/**
 * @file profile-model.ts
 * @brief 个人主页领域模型：DTO → 视图模型转换纯函数。
 * @description 把用户与笔记列表响应映射为视图结构；计数万级缩写等展示逻辑集中于此便于复用。
 */
import type { UserProfile as ServiceProfile } from "@/services/auth";
import type { Note as ServiceNote } from "@/services/notes";
import type {
  ProfileDraft,
  ProfileNote,
  ProfileTab,
  UserProfile,
} from "./types";

export const PROFILE_TABS: ProfileTab[] = [
  { key: "notes", label: "笔记" },
  { key: "likes", label: "赞过" },
  { key: "collections", label: "收藏" },
];

export const EMPTY_PROFILE_DRAFT: ProfileDraft = {
  nickname: "",
  bio: "",
  gender: "UNKNOWN",
};

/** 请求失败或字段缺失时保留同一用户 id，绝不换成其他用户。 */
export function emptyProfile(userId: number): UserProfile {
  return {
    id: userId,
    nickname: `用户 #${userId}`,
    bio: "",
    avatarUrl: "",
    gender: "UNKNOWN",
    stats: {
      noteCount: 0,
      followerCount: 0,
      followingCount: 0,
      likeReceivedCount: 0,
    },
    createdAt: "",
    status: "ACTIVE",
  };
}

export function mapProfile(
  profile: ServiceProfile,
  routeUserId: number,
): UserProfile {
  const id = profile.id || routeUserId;
  return {
    ...emptyProfile(id),
    id,
    nickname: profile.nickname || `用户 #${routeUserId}`,
    bio: profile.bio || "",
    avatarUrl: profile.avatarUrl || "",
    gender: (profile.gender as UserProfile["gender"]) || "UNKNOWN",
    status: profile.status === "BANNED" ? "BANNED" : "ACTIVE",
    createdAt: profile.createdAt || "",
    stats: {
      noteCount: profile.noteCount || 0,
      followerCount: profile.followerCount || 0,
      followingCount: profile.followingCount || 0,
      likeReceivedCount: profile.likeReceivedCount || 0,
    },
  };
}

export function mapProfileNote(note: ServiceNote): ProfileNote {
  return {
    id: note.id,
    title: note.title || `笔记 #${note.id}`,
    likes: note.likeCount || 0,
    category: note.categoryId ? `分类 ${note.categoryId}` : "未分类",
  };
}

export function formatCount(count: number): string {
  if (count >= 10000) return `${(count / 10000).toFixed(1)}w`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}
