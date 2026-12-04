/**
 * @file feed.ts
 * @brief 信息流 API 服务：会话创建与 Feed 分页获取。
 * @description 维护 sessionId 与 nextCursor 的传递；匿名请求不携带用户头由后端规范化为 0。
 */
// 推荐 service 保留后端的 session + cursor 语义：session 承载曝光去重和实验分桶，
// cursor 避免内容插入导致页码漂移。它只负责传输，不自动降级；首页捕获失败后
// 才切换确定性的离线热门流，并用 requestId/AbortController 隔离过期响应。

import { api, type PageResult } from "./api";

// 排序由后端模型完成，前端按返回顺序渲染，不参与推荐计算。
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

export interface FeedResponse {
  items: FeedItem[];
  nextCursor: string | null;
  hasMore: boolean;
  channelCounts: Record<string, number>;
  timing: Record<string, number>;
  /** 服务端生成本页快照的策略号（召回空间|排序契约）；只读，客户端不参与计算。 */
  policyVersion?: string | null;
}

export interface FeedSession {
  sessionId: string;
  expiresAt: number;
  userId: number;
}

/**
 * 一条客户端可视曝光。
 *
 * eventId 由客户端在「卡片首次进入可视区」时生成并保持不变：服务端按
 * (user, eventId) 唯一约束去重，因此重试与离线补发不会重复计曝光。
 */
export interface ExposureEventPayload {
  eventId: string;
  noteId: number;
  sessionId: string;
  position: number;
  dwellMs?: number;
  visibleRatio?: number;
}

/** 上报结果：accepted+duplicate+rejected = 去重后的本批条数。 */
export interface ExposureReportResult {
  accepted: number;
  duplicate: number;
  rejected: number;
}

export const feedService = {
  createSession: () => api.post<FeedSession>("/feed/session"),

  // cursor 为空即第一页；后续页必须沿用上次返回的 nextCursor 维持同一快照。
  getFeed: (sessionId: string, cursor?: string, pageSize = 20) => {
    const params = new URLSearchParams({
      sessionId,
      pageSize: String(pageSize),
    });
    if (cursor) params.set("cursor", cursor);
    return api.get<FeedResponse>(`/feed?${params}`);
  },

  refreshFeed: (sessionId: string) =>
    api.post<FeedResponse>(`/feed/refresh?sessionId=${sessionId}`),

  getSessionStatus: (sessionId: string) =>
    api.get<{
      valid: boolean;
      expiresAt?: number;
      userId?: number;
      reason?: string;
    }>(`/feed/session/${sessionId}/status`),

  // 可视曝光上报：只在卡片真正进入可视区后调用，必须登录（匿名没有稳定身份可归因）。
  reportExposures: (events: ExposureEventPayload[]) =>
    api.post<ExposureReportResult>("/feed/exposure", { events }),
};
