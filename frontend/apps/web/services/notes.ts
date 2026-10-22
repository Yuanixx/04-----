/**
 * @file notes.ts
 * @brief 笔记 API 服务：详情/发布/编辑/删除/相关推荐请求。
 * @description 对应后端 note 端点族；发布携带图片 URL 列表，详情返回含标签与图片的完整投影。
 */
// 笔记 service 负责 JSON 详情、发布和用户笔记分页；媒体上传故意留给发布页的
// FormData 流程，避免 JSON ApiClient 错误设置 multipart Content-Type。Java Spring
// Page 与 Go/Rust cursor page 在这里归一化，页面只消费一种 PageResult。网络失败
// 不在 service 内吞掉：详情页可降级只读占位，发布页则保留草稿并要求重试。

import { api, type PageResult } from "./api";

/** 笔记 JSON 契约；详情特有的 images/tags 对发布和列表响应保持可选。 */
export interface Note {
  id: number;
  title: string;
  content: string;
  userId: number;
  visibility: string;
  status: string;
  categoryId: number | null;
  locationLat: number | null;
  locationLng: number | null;
  createdAt: string;
  updatedAt: string;
  likeCount?: number;
  // GET /notes/:id 返回持久化详情字段；POST/列表可能省略，调用方不能伪造替代值。
  images?: NoteImage[];
  tags?: string[];
}

/** 已持久化笔记图片；sortOrder 从 0 开始，空尺寸由页面提供安全比例。 */
export interface NoteImage {
  id: number;
  url: string;
  width: number | null;
  height: number | null;
  sortOrder: number;
}

/** 创建笔记 payload；可选字段缺失时沿用后端默认策略。 */
export interface CreateNoteRequest {
  title: string;
  content: string;
  categoryId?: number;
  visibility?: string;
  tags?: string[];
  images?: { url: string; width: number; height: number }[];
}

interface SpringPage<T> {
  content: T[];
  number: number;
  size: number;
  totalElements: number;
  last?: boolean;
}

interface CursorPage<T> {
  items: T[];
  nextCursor?: string | null;
  cursor?: string | null;
  hasMore?: boolean;
  pageSize?: number;
}

type NotesPagePayload<T> = SpringPage<T> | CursorPage<T>;

/** Java Spring Page 与 Go/Rust cursor page 在 service 边界统一为 Web PageResult。 */
export function normalizeNotesPage<T>(
  payload: NotesPagePayload<T>,
): PageResult<T> {
  // Spring Page 用 number/last/size；cursor 服务直接透传。通过 `content` 判别而非
  // 后端实现名称，使 Java 与 Go/Rust 部署共享同一页面调用方。
  if ("content" in payload) {
    const hasMore =
      typeof payload.last === "boolean"
        ? !payload.last
        : (payload.number + 1) * payload.size < payload.totalElements;
    return {
      items: payload.content,
      nextCursor: hasMore ? String(payload.number + 1) : null,
      hasMore,
      pageSize: payload.size,
    };
  }

  const nextCursor = payload.nextCursor ?? payload.cursor ?? null;
  return {
    items: payload.items,
    nextCursor,
    hasMore: payload.hasMore ?? nextCursor !== null,
    pageSize: payload.pageSize ?? payload.items.length,
  };
}

/** 笔记领域 API。 */
export const noteService = {
  getNote: (id: number) => api.get<Note>(`/notes/${id}`),

  // id 由后端生成，创建后以返回值而非请求体为准。
  createNote: (data: CreateNoteRequest) => api.post<Note>("/notes", data),

  getUserNotes: async (userId: number, page = 0, size = 20) => {
    const payload = await api.get<NotesPagePayload<Note>>(
      `/notes?userId=${userId}&page=${page}&size=${size}`,
    );
    return normalizeNotesPage(payload);
  },
};
