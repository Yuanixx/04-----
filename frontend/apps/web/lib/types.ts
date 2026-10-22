/**
 * @file types.ts
 * @brief 前端共享领域类型：笔记、用户、分页等核心结构。
 * @description 与后端 DTO 契约对齐的 TS 类型单一来源；字段增删必须同步 services 层映射。
 */
// 这些接口描述跨页面共享的数据形状，而不是运行时校验器；API 层负责响应信封
// 和基础类型转换，页面层再根据可选字段决定占位文案。修改字段时应同步后端 DTO
// 与对应 service 的映射，避免详情、推荐流和个人页各自解释同一字段。

/** 用户完整信息；只用于需要邮箱/账号状态的受权页面。 */
export interface User {
  id: number;
  nickname: string;
  email: string;
  avatarUrl: string | null;
  bio: string;
  gender: "MALE" | "FEMALE" | "UNKNOWN";
  role: "USER" | "ADMIN";
  status: "ACTIVE" | "BANNED";
  createdAt: string;
}

/** 跨页面共享的笔记核心字段。 */
export interface Note {
  id: number;
  title: string;
  content: string;
  userId: number;
  visibility: "PUBLIC" | "PRIVATE" | "FOLLOWERS";
  status: "PENDING" | "APPROVED" | "REJECTED";
  categoryId: number | null;
  locationLat: number | null;
  locationLng: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 两级评论关系：parentId 指直接父级，rootId 指根评论。 */
export interface Comment {
  id: number;
  noteId: number;
  userId: number;
  content: string;
  parentId: number | null;
  rootId: number | null;
  status: "VISIBLE" | "DELETED" | "HIDDEN";
  createdAt: string;
  updatedAt: string;
}

/** 推荐流精简卡片；score 由后端排序链计算，前端不重新解释。 */
export interface FeedItem {
  noteId: number;
  score: number;
  title: string | null;
  coverUrl: string | null;
  authorName: string | null;
  authorAvatar: string | null;
  likeCount: number;
  commentCount: number;
  category: string | null;
}

/** 搜索响应；items 在页面映射处按搜索类型做运行时收窄。 */
export interface SearchResult {
  items: Record<string, unknown>[];
  page: number;
  size: number;
  total: number;
  query: string;
}

/** 游标分页的通用结构。 */
export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

/** 后端统一响应信封；页面通常只接触 ApiClient 解包后的 data。 */
export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
  timestamp: string | number;
}
