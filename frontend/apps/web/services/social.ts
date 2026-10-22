/**
 * @file social.ts
 * @brief 社交 API 服务：点赞/收藏/关注/评论请求。
 * @description 对应后端 social/favorite 端点族；toggle 语义由后端保证，前端只透传并消费最新计数。
 */
// 社交 service 封装点赞、关注和评论的真实写/读契约，不持有 UI 状态。点赞与关注
// 都是服务端 toggle 语义，页面可先乐观更新但必须在失败时回滚；评论用 parentId
// 和 rootId 表达两级关系。读取失败由详情页隔离为局部空态，不在此伪造评论。

import { api } from "./api";

export interface Comment {
  id: number;
  noteId: number;
  userId: number;
  content: string;
  parentId: number | null;
  rootId: number | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export const socialService = {
  toggleLike: (noteId: number) =>
    api.post<{ liked: boolean; count: number }>("/like", { noteId }),

  getLikeCount: (noteId: number) =>
    api.get<{ count: number }>(`/notes/${noteId}/likes`),

  follow: (userId: number) => api.post<void>("/follow", { userId }),

  getFollowers: (userId: number) =>
    api.get<number[]>(`/users/${userId}/followers`),

  getFollowing: (userId: number) =>
    api.get<number[]>(`/users/${userId}/following`),

  // parentId/rootId 供回复使用：parentId 挂到指定评论，rootId 挂到根评论。
  addComment: (
    noteId: number,
    content: string,
    parentId?: number,
    rootId?: number,
  ) => api.post<Comment>("/comments", { noteId, content, parentId, rootId }),

  getComments: (noteId: number, page = 0, size = 20) =>
    api.get<Comment[]>(`/notes/${noteId}/comments?page=${page}&size=${size}`),

  getReplies: (commentId: number) =>
    api.get<Comment[]>(`/comments/${commentId}/replies`),

  deleteComment: (commentId: number) =>
    api.delete<void>(`/comments/${commentId}`),
};
