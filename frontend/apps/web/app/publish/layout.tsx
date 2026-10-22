/**
 * @file layout.tsx
 * @brief 发布页布局：登录门槛与居中容器。
 * @description 为 /publish 提供布局；未登录访问时引导至登录页。
 */
/**
 * 发布页路由布局（App Router layout 约定）。
 *
 * 职责：只声明 SEO metadata，不包裹任何额外 DOM 或 Provider；
 * 表单状态由 page.tsx 内的 usePublishForm 管理，与布局解耦。
 */
import type { Metadata } from "next";
// 复用站点级工具：读取部署域名，拼出绝对 URL；本地开发返回空串。
import { getAbsoluteSiteUrl } from "../site-url";

// 发布表单是私有工作流，不进入站点索引；部署 URL 仅用于规范化浏览器 metadata。
const publishUrl = getAbsoluteSiteUrl("/publish");

/**
 * 页面 metadata：
 * - robots index/follow 双关：草稿内容属用户私有数据，禁止被搜索引擎收录或顺链爬取；
 * - canonical/openGraph 仅在拿到真实部署域名时输出，
 *   避免把 localhost 写进线上 HTML（条件展开写法保证字段整体缺省）。
 */
export const metadata: Metadata = {
  title: "发布笔记",
  // canonical 声明规范地址，防止带 query 的变体 URL 被当作重复页面。
  ...(publishUrl ? { alternates: { canonical: publishUrl } } : {}),
  // 分享到社交平台时使用的规范化 og:url。
  ...(publishUrl ? { openGraph: { url: publishUrl } } : {}),
  robots: {
    index: false,
    follow: false,
  },
};

/** 透传 children：发布页不需要共享侧栏/头部，由全局根布局统一提供。 */
export default function PublishLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
