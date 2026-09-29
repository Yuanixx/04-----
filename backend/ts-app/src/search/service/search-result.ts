/**
 * @file search-result.ts
 * @brief 搜索结果类型与 ES 命中 → 列表 DTO 的映射函数。
 * @description 统一主搜索与建议两条路径的返回形状；字段投影与前端搜索页契约一致。
 */
/**
 * 搜索响应的不可变分页载体，对应 Java SearchService.SearchResult record。
 * items 包含文档字段与 `_score`，total 是 ES/PG 命中总数，query 是小写去空格后的查询词；
 * ES/DB 故障时以同一结构返回 total=0 的空页。
 */
export class SearchResult {
  constructor(
    /** 命中条目：文档字段 + 相关性得分 _score（数据库降级路径无得分）。 */
    readonly items: Array<Record<string, unknown>>,
    /** 当前页码，从 0 开始。 */
    readonly page: number,
    /** 页大小，合法区间 1..100。 */
    readonly size: number,
    /** ES/PG 命中总数；依赖故障降级时为 0。 */
    readonly total: number,
    /** 归一化查询词（小写 + 去首尾空白），与热词/历史记录口径一致。 */
    readonly query: string,
  ) {}
}
