/**
 * @file page-result.ts
 * @brief Spring Page 风格分页结果的类型与工厂函数（ofPage/emptyPage）。
 * @description 提供 PageResult<T> 结构与构造辅助，配合 springPage 产出与 Java Page 默认 JSON 序列化一致的形状（content/pageable/totalPages/first/last 等）。分页语义 page 从 0 计、offset=page*size。
 */
/**
 * 游标分页契约（对齐 Java PageResult）：cursor 为下一页游标（null 表示无更多页），
 * hasMore 提示前端是否继续请求。offset 分页一律不用，避免深翻页性能问题。
 */

/** 单页数据：items 为当前页条目，cursor 为下一页续拉凭证（null 表示没有更多）。 */
export interface PageResult<T> {
  /** 当前页条目列表；空页为 []。 */
  items: T[];
  /** 续拉游标（通常是最后一条记录排序键的编码）；null 表示已到末尾。 */
  cursor: string | null;
  /** 是否可能还有下一页；false 时客户端应停止翻页。 */
  hasMore: boolean;
  /** 本页页大小，回显给客户端便于其发起下一页请求。 */
  pageSize: number;
}

/** 分页构造工厂：把仓储层查到的四要素组装为标准分页响应。 */
export function ofPage<T>(
  items: T[],
  cursor: string | null,
  hasMore: boolean,
  pageSize: number,
): PageResult<T> {
  return { items, cursor, hasMore, pageSize };
}

/** 空页工厂：pageSize 固定 20（全应用约定默认页大小），用于无结果时的兜底返回。 */
export function emptyPage<T>(): PageResult<T> {
  return { items: [], cursor: null, hasMore: false, pageSize: 20 };
}
