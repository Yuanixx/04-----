/**
 * @file types.ts
 * @brief 搜索页共享类型：结果视图模型与组件 props 声明。
 * @description 集中页面内部契约；与 services/search 的 API 类型分层隔离。
 */
/**
 * 搜索结果在页面边界内使用的稳定展示模型。
 * source 标记条目来源：api 为后端搜索命中，local 为降级时的本地过滤结果；
 * imageUrl/createdAt 可选：本地数据可能缺失这两个字段，UI 需做占位兜底。
 */
export interface NoteItem {
  id: string;
  source: "api" | "local";
  title: string;
  author: string;
  likes: number;
  tags: string[];
  imageUrl?: string;
  createdAt?: string;
}

/** 搜索结果支持的客户端排序方式。 */
export type SearchSort = "relevance" | "latest" | "popular";

/**
 * 搜索请求生命周期：
 * idle 尚未发起（无 query 或已重置）→ loading 请求进行中 → ready 结果就绪。
 */
export type SearchStatus = "idle" | "loading" | "ready";

/**
 * 一次关键词搜索的完整可恢复状态，缓存和当前视图共享同一形状。
 * degraded 为 true 表示后端不可用、结果来自本地降级数据；
 * apiError 保存最近一次后端错误文案，供 UI 提示与重试。
 */
export interface SearchSnapshot {
  query: string;
  status: SearchStatus;
  results: NoteItem[];
  total: number;
  degraded: boolean;
  apiError: string;
}
