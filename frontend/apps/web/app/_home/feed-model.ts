/**
 * @file feed-model.ts
 * @brief 信息流领域模型：FeedItem DTO → 卡片视图模型转换。
 * @description 统一封面缺省、计数缩写与作者字段；转换纯函数便于复用与测试。
 */
import type { FeedItem } from "@/services/feed";
import type { FeedNote, FeedTab } from "./feed-types";

export const FEED_PAGE_SIZE = 12;

export const FEED_TABS: FeedTab[] = [
  { key: "recommend", label: "推荐" },
  { key: "穿搭", label: "穿搭" },
  { key: "美食", label: "美食" },
  { key: "彩妆", label: "彩妆" },
  { key: "影视", label: "影视" },
  { key: "职场", label: "职场" },
  { key: "情感", label: "情感" },
  { key: "家居", label: "家居" },
  { key: "游戏", label: "游戏" },
  { key: "旅行", label: "旅行" },
  { key: "健身", label: "健身" },
  { key: "视频", label: "视频" },
];

const SAFE_REMOTE_COVER_ORIGINS = new Set([
  "http://localhost:9000",
  "http://localhost:8082",
  "https://picsum.photos",
]);

/** CSS masonry 每个断点下的真实列宽，供 Next Image 选择最小可用候选。 */
export const FEED_IMAGE_SIZES = [
  "(min-width: 1564px) 275px",
  "(min-width: 1424px) calc((100vw - 192px) / 5)",
  "(min-width: 1192px) calc((100vw - 136px) / 4)",
  "(min-width: 1024px) calc((100vw - 112px) / 3)",
  "(min-width: 696px) calc((100vw - 96px) / 3)",
  "(min-width: 640px) calc((100vw - 60px) / 2)",
  "calc((100vw - 36px) / 2)",
].join(", ");

/** 把后端 FeedItem 映射为稳定的瀑布流展示模型。 */
export function mapFeedItems(items: FeedItem[]): FeedNote[] {
  return items.map((item, index) => ({
    id: item.noteId,
    title: item.title || `笔记 #${item.noteId}`,
    category: item.category || "推荐",
    author: item.authorName || "用户",
    likes: item.likeCount || 0,
    imgW: 400,
    imgH: 400 + (index % 3) * 67,
    // 页内下标即后端曝光 position 的口径（每页从 0 重新计数）。
    position: index,
    coverUrl: item.coverUrl,
    href: `/note/${item.noteId}`,
  }));
}

export function filterFeedNotes(notes: FeedNote[], tab: string): FeedNote[] {
  return tab === "recommend"
    ? notes
    : notes.filter((note) => note.category === tab);
}

export function formatLikeCount(count: number): string {
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}w`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

/** 用稳定字符串 hash 生成头像占位色，服务端与 hydration 结果始终一致。 */
export function getAvatarColor(name: string): string {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = name.charCodeAt(index) + ((hash << 5) - hash);
  }
  return `hsl(${Math.abs(hash) % 360}, 55%, 60%)`;
}

function getFallbackCover(note: FeedNote): string {
  const seed = note.id * 7 + 13;
  return `https://picsum.photos/seed/note${seed}/${note.imgW * 2}/${note.imgH * 2}`;
}

/**
 * 将后端封面限制在 Next 配置允许的来源内。
 *
 * 同源地址只接受公开媒体路由，协议相对 URL、data URL 与未知 origin 均回退到
 * 确定性占位图，避免由内容字段把 Image Optimizer 变成任意地址取回器。
 */
export function getSafeCoverSource(note: FeedNote): string {
  const candidate = note.coverUrl?.trim();
  if (!candidate) return getFallbackCover(note);

  try {
    const parsed = new URL(candidate, "http://moment.local");
    if (parsed.origin === "http://moment.local") {
      const isMediaPath =
        candidate.startsWith("/") && parsed.pathname.startsWith("/media/");
      return isMediaPath
        ? `${parsed.pathname}${parsed.search}`
        : getFallbackCover(note);
    }

    const hasCredentials = Boolean(parsed.username || parsed.password);
    return SAFE_REMOTE_COVER_ORIGINS.has(parsed.origin) && !hasCredentials
      ? parsed.toString()
      : getFallbackCover(note);
  } catch {
    return getFallbackCover(note);
  }
}
