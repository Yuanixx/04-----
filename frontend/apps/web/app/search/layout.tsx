/**
 * @file layout.tsx
 * @brief 搜索页布局：顶部搜索框常驻容器。
 * @description 为 /search 提供带搜索输入的布局；输入状态提升供 page 使用。
 */
/**
 * 搜索页路由布局（App Router layout 约定）。
 * 只负责 SEO metadata：搜索结果随 query 动态变化，布局层不做任何包裹结构。
 */
import type { Metadata } from "next";
// 读取部署域名拼绝对 URL；本地开发拿不到域名时返回空串。
import { getAbsoluteSiteUrl } from "../site-url";

// 搜索页 canonical 固定到无 query 的发现入口，避免每个关键词/排序组合制造重复页面。
const searchUrl = getAbsoluteSiteUrl("/search");
// 标题与描述抽成常量：metadata 与 openGraph 需要复用同一份文案。
const SEARCH_TITLE = "发现内容";
const SEARCH_DESCRIPTION = "在 Moment 搜索笔记、用户和兴趣标签。";

/**
 * metadata 说明：
 * - 不设置 robots 限制：发现页允许被收录，作为内容入口引流；
 * - canonical 固定指向 /search 本身（不带 q/sort），
 *   使所有搜索变体 URL 在搜索引擎眼中归一到同一页面；
 * - openGraph 仅在有部署域名时整体展开，防止 localhost 泄漏到线上。
 */
export const metadata: Metadata = {
  title: SEARCH_TITLE,
  description: SEARCH_DESCRIPTION,
  ...(searchUrl
    ? {
        alternates: { canonical: searchUrl },
        openGraph: {
          // as const 断言：让 type 字面量满足 Metadata 的类型收窄要求。
          type: "website" as const,
          locale: "zh_CN",
          siteName: "Moment",
          title: SEARCH_TITLE,
          description: SEARCH_DESCRIPTION,
          url: searchUrl,
        },
      }
    : {}),
};

/** 透传 children：搜索页无独享侧栏，全局导航由根布局提供。 */
export default function SearchLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
