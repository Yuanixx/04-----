/**
 * @file search.ts
 * @brief 搜索 API 服务：搜索、建议、热词与历史管理请求。
 * @description 对应后端 search 端点族；历史读写需登录态，热词为公开聚合接口。
 */
// 搜索 service 只封装查询、联想、热词和用户历史的 HTTP 契约。不同搜索类型的
// item 字段由后端决定，因此先保留 unknown record，再由页面映射并丢弃无效项。
// 离线本地搜索、缓存与旧请求取消属于页面状态机，不在传输层静默处理。

import { api } from "./api";

export interface SearchResult {
  items: Record<string, unknown>[];
  page: number;
  size: number;
  total: number;
  query: string;
}

export const searchService = {
  // type 可选 note/user/tag，默认搜笔记。
  search: (query: string, type = "note", page = 0, size = 20) => {
    const params = new URLSearchParams({
      q: query,
      type,
      page: String(page),
      size: String(size),
    });
    return api.get<SearchResult>(`/search?${params}`);
  },

  suggest: (prefix: string) =>
    api.get<string[]>(`/search/suggest?prefix=${encodeURIComponent(prefix)}`),

  hotQueries: () => api.get<string[]>("/search/hot"),

  getHistory: () => api.get<string[]>("/search/history"),

  clearHistory: () => api.delete<void>("/search/history"),
};
