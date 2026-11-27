/**
 * @file search.ts
 * @brief 站内搜索工具：章节内容的本地索引与匹配。
 * @description 构建倒排的小型索引并按相关度返回命中；纯客户端实现不依赖外部服务。
 */
/**
 * 客户端全文搜索（交互边界，轻量校验）。
 *
 * 数据已由构建期管线清洗与限长（searchText 上限 2MB/篇），
 * 这里只做查询输入规范化与结果数量护栏，不重复验证数据。
 */
import type { DocData } from './types';

const MAX_QUERY_LENGTH = 200; // 交互边界：查询过长属于滥用输入，截断处理
const MAX_RESULTS = 60; // 结果数量护栏：61 篇文档的站点无需无限列表

export interface SearchMatch {
  doc: DocData;
  /** 命中优先级：标题 3 / 路径 2 / 正文 1 */
  score: number;
}

export function normalizeQuery(query: string): string {
  const trimmed = query.trim().toLocaleLowerCase('zh-CN');
  if (trimmed.length > MAX_QUERY_LENGTH) return trimmed.slice(0, MAX_QUERY_LENGTH);
  return trimmed;
}

export function searchDocuments(docs: readonly DocData[], query: string): SearchMatch[] {
  const normalized = normalizeQuery(query);
  if (!normalized) return [];
  const matches: SearchMatch[] = [];
  for (const doc of docs) {
    const titleHit = doc.title.toLocaleLowerCase('zh-CN').includes(normalized);
    const pathHit = doc.path.toLocaleLowerCase('zh-CN').includes(normalized);
    const bodyHit = doc.searchText.includes(normalized);
    if (!titleHit && !pathHit && !bodyHit) continue;
    matches.push({ doc, score: titleHit ? 3 : pathHit ? 2 : 1 });
    if (matches.length >= MAX_RESULTS) break;
  }
  return matches.sort((a, b) => b.score - a.score);
}
