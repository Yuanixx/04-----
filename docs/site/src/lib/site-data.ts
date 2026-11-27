/**
 * @file site-data.ts
 * @brief 站点数据聚合：加载 build-data 产物的统一入口。
 * @description 类型化导出章节、流程图与状态数据；页面组件只经此读取产物，禁止直接读源文件。
 */
/**
 * 可信数据入口：加载构建期产物 site-data.json。
 *
 * WHY: 该 JSON 由 scripts/build-data.ts 在 next build 之前生成，
 * 数据源的所有 unknown 校验、资源上限与数值 clamp 已在 Node 侧完成
 * （Boundary 一次校验）。这里的两跳 cast 是「校验已完成」的边界记录，
 * 组件层从此直接消费可信类型，不再重复验证。
 */
import rawSiteData from '../generated/site-data.json';
import type { DocData, SiteData } from './types';

export const siteData = rawSiteData as unknown as SiteData;

const docByPath = new Map<string, DocData>();
const docBySlug = new Map<string, DocData>();
for (const doc of siteData.documents) {
  docByPath.set(doc.path, doc);
  docBySlug.set(doc.slug, doc);
}

/** 文档路径 → 数据（阅读器与内链使用） */
export function findDocByPath(docPath: string): DocData | undefined {
  return docByPath.get(docPath);
}

/** URL slug → 数据（动态路由参数） */
export function findDocBySlug(slug: string): DocData | undefined {
  return docBySlug.get(slug);
}

/** 组顺序 = 组清单顺序，组内按路径排序（旧版 orderedDocs 语义）。 */
export function orderedDocs(): DocData[] {
  const byGroup = new Map<string, DocData[]>();
  for (const doc of siteData.documents) {
    const bucket = byGroup.get(doc.group);
    if (bucket) bucket.push(doc);
    else byGroup.set(doc.group, [doc]);
  }
  const out: DocData[] = [];
  for (const group of siteData.groups) {
    const list = byGroup.get(group.key);
    if (!list) continue;
    list.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));
    out.push(...list);
  }
  return out;
}

/** 上一篇/下一篇（按有序目录定位）。 */
export function neighborsOf(docPath: string): { prev?: DocData; next?: DocData } {
  const ordered = orderedDocs();
  const index = ordered.findIndex((doc) => doc.path === docPath);
  if (index < 0) return {};
  const out: { prev?: DocData; next?: DocData } = {};
  const prev = index > 0 ? ordered[index - 1] : undefined;
  const next = index < ordered.length - 1 ? ordered[index + 1] : undefined;
  if (prev) out.prev = prev;
  if (next) out.next = next;
  return out;
}

/** 文档 kind（组类型徽章文案）。 */
export function kindOf(doc: DocData): string {
  const group = siteData.groups.find((g) => g.key === doc.group);
  return group?.kind ?? '文档';
}
