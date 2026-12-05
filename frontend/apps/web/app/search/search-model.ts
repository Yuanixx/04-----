/**
 * @file search-model.ts
 * @brief 搜索领域模型：结果 DTO → 视图模型转换与去重。
 * @description 规范化搜索结果结构并按笔记 ID 去重；高亮片段生成在此完成。
 */
import { DEMO_CONTENT_ENABLED, SEARCH_MOCK_NOTES } from "@/lib/mock-notes";
import type { NoteItem, SearchSnapshot, SearchSort } from "./types";

export const MAX_QUERY_LENGTH = 100;
export const MAX_CACHED_QUERIES = 20;

export const EMPTY_SNAPSHOT: SearchSnapshot = {
  query: "",
  status: "idle",
  results: [],
  total: 0,
  degraded: false,
  apiError: "",
};

export const HOT_TAGS: { label: string; emoji: string }[] = [
  { label: "探店", emoji: "🔥" },
  { label: "咖啡", emoji: "☕" },
  { label: "穿搭", emoji: "👗" },
  { label: "旅行", emoji: "✈️" },
  { label: "美食", emoji: "🍜" },
  { label: "摄影", emoji: "📷" },
  { label: "家居", emoji: "🏠" },
  { label: "读书", emoji: "📖" },
  { label: "健身", emoji: "💪" },
  { label: "美妆", emoji: "💄" },
];

export const SORT_TABS: { key: SearchSort; label: string }[] = [
  { key: "relevance", label: "综合" },
  { key: "latest", label: "最新" },
  { key: "popular", label: "热门" },
];

export const COVER_ASPECT_CLASSES = [
  "aspect-[4/5]",
  "aspect-[3/5]",
  "aspect-[5/6]",
  "aspect-[7/10]",
  "aspect-[9/10]",
  "aspect-[16/25]",
  "aspect-[11/10]",
] as const;

const SEARCH_SNAPSHOT_CACHE = new Map<string, SearchSnapshot>();
const MOCK_RESULTS: NoteItem[] = SEARCH_MOCK_NOTES.map((note) => ({
  id: String(note.id),
  source: "local",
  title: note.title,
  author: note.author,
  likes: note.likes,
  tags: note.tags,
}));

/**
 * 发现位默认数据：仅在演示内容开启时用静态笔记填充，否则留空由真实搜索接口驱动。
 * 搜索页在无关键词时依赖它渲染「发现更多」，因此这里必须是显式空数组而不是 undefined。
 */
export const DISCOVERY_RESULTS = DEMO_CONTENT_ENABLED
  ? MOCK_RESULTS.slice(0, 12)
  : [];

/** 把 URL 中的任意排序值收窄为页面支持的排序类型。 */
export function parseSearchSort(value: string | null): SearchSort {
  return value === "latest" || value === "popular" ? value : "relevance";
}

/** 读取关键词快照；调用方只能消费，不应原地修改返回对象。 */
export function getCachedSnapshot(query: string): SearchSnapshot | undefined {
  return SEARCH_SNAPSHOT_CACHE.get(query);
}

/** 写入最多 20 个查询的 LRU 风格快照，并淘汰最早未命中的关键词。 */
export function cacheSnapshot(snapshot: SearchSnapshot): void {
  SEARCH_SNAPSHOT_CACHE.delete(snapshot.query);
  SEARCH_SNAPSHOT_CACHE.set(snapshot.query, snapshot);
  if (SEARCH_SNAPSHOT_CACHE.size <= MAX_CACHED_QUERIES) return;
  const oldestQuery = SEARCH_SNAPSHOT_CACHE.keys().next().value;
  if (oldestQuery) SEARCH_SNAPSHOT_CACHE.delete(oldestQuery);
}

/** 生成稳定的非安全 hash，只用于图片 seed 和瀑布流比例。 */
export function hashId(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

/** 根据笔记 id 返回确定的封面比例类，避免列表重排。 */
export function coverAspectClass(id: string): string {
  return COVER_ASPECT_CLASSES[hashId(id) % COVER_ASPECT_CLASSES.length];
}

/** 以页面既有的中文缩写格式展示点赞数。 */
export function formatLikes(value: number): string {
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)}w`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/** 仅为 API 结果生成详情链接；本地展示数据没有对应的持久化详情。 */
export function detailHref(
  item: NoteItem,
  query: string,
  sort: SearchSort,
): string | null {
  if (item.source !== "api") return null;
  const params = new URLSearchParams({ from: "search" });
  if (query) params.set("q", query);
  if (sort !== "relevance") params.set("sort", sort);
  return `/note/${item.id}?${params.toString()}`;
}

function mapSearchItem(
  item: Record<string, unknown>,
  fallbackTitle: string,
): NoteItem | null {
  const id = Number(item.id ?? item.noteId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;

  const rawLikes = Number(item.likeCount ?? item.likes ?? 0);
  const rawImageUrl = item.coverUrl ?? item.imageUrl;
  const rawCreatedAt = item.createdAt ?? item.created_at;
  return {
    id: String(id),
    source: "api",
    title: String(item.title || fallbackTitle),
    author: String(item.authorName || item.author || "用户"),
    likes: Number.isFinite(rawLikes) ? Math.max(0, rawLikes) : 0,
    tags: Array.isArray(item.tags)
      ? item.tags.filter((tag): tag is string => typeof tag === "string")
      : [fallbackTitle],
    imageUrl:
      typeof rawImageUrl === "string" && rawImageUrl ? rawImageUrl : undefined,
    createdAt: typeof rawCreatedAt === "string" ? rawCreatedAt : undefined,
  };
}

async function searchNotesLocal(query: string): Promise<NoteItem[]> {
  // 演示内容关闭时不返回本地假结果：搜不到就展示空结果与错误提示，
  // 让用户明确知道「没有命中」，而不是把静态笔记伪装成搜索结果。
  if (!DEMO_CONTENT_ENABLED) {
    return [];
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const normalizedQuery = query.toLowerCase();
  return MOCK_RESULTS.filter(
    (note) =>
      note.title.toLowerCase().includes(normalizedQuery) ||
      note.tags.some((tag) => tag.toLowerCase().includes(normalizedQuery)) ||
      note.author.includes(query),
  );
}

function readySnapshot(
  query: string,
  items: NoteItem[],
  total: number,
): SearchSnapshot {
  return {
    query,
    status: "ready",
    results: items,
    total: Number.isFinite(total)
      ? Math.max(total, items.length)
      : items.length,
    degraded: false,
    apiError: "",
  };
}

async function degradedSnapshot(
  query: string,
  apiError: string,
): Promise<SearchSnapshot> {
  try {
    const results = await searchNotesLocal(query);
    return {
      query,
      status: "ready",
      results,
      total: results.length,
      degraded: true,
      apiError,
    };
  } catch {
    return {
      query,
      status: "ready",
      results: [],
      total: 0,
      degraded: true,
      apiError,
    };
  }
}

/** 请求真实搜索服务，失败时返回带 degraded 标记的确定性本地快照。 */
export async function resolveSearchSnapshot(
  query: string,
): Promise<SearchSnapshot> {
  try {
    const { searchService } = await import("@/services/search");
    const data = await searchService.search(query);
    const items = data.items.flatMap((item) => {
      const mappedItem = mapSearchItem(item, query);
      return mappedItem ? [mappedItem] : [];
    });
    return readySnapshot(query, items, Number(data.total));
  } catch (error) {
    const message = error instanceof Error ? error.message : "搜索服务不可用";
    return degradedSnapshot(query, message);
  }
}

/** 对当前快照做稳定的纯客户端排序，不触发新的后端请求。 */
export function sortSearchResults(
  items: NoteItem[],
  sort: SearchSort,
): NoteItem[] {
  if (sort === "relevance") return items;
  const copied = [...items];
  if (sort === "popular")
    return copied.sort((left, right) => right.likes - left.likes);

  return copied.sort((left, right) => {
    const leftTime = left.createdAt ? Date.parse(left.createdAt) : Number.NaN;
    const rightTime = right.createdAt
      ? Date.parse(right.createdAt)
      : Number.NaN;
    const safeLeftTime = Number.isFinite(leftTime) ? leftTime : 0;
    const safeRightTime = Number.isFinite(rightTime) ? rightTime : 0;
    if (safeRightTime !== safeLeftTime) return safeRightTime - safeLeftTime;
    return Number(right.id) - Number(left.id);
  });
}
