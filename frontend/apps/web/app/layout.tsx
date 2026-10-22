/**
 * @file layout.tsx
 * @brief 根布局：全局样式、字体与 HTML 骨架。
 * @description 定义 html/body 基础结构与全局元数据；主题类名挂载点供明暗切换使用。
 */
// 根布局集中输出全站 metadata、viewport 与 SiteShell。字体使用 CSS system stack，
// 不在首屏下载大型 CJK webfont；metadataBase/canonical 只接受经 site-url 校验的
// 部署域名，因此本地开发不会把 localhost 写进 robots、sitemap 或分享链接。

import type { Metadata, Viewport } from "next";
import "./globals.css";
import { SiteShell } from "./site-shell";
import { getAbsoluteSiteUrl, getSiteUrl } from "./site-url";

const SITE_TITLE = "Moment - 发现美好生活";
const SITE_DESCRIPTION = "Moment 是一个围绕兴趣、创作者与真实内容的发现社区。";
const siteUrl = getSiteUrl();
const homeUrl = getAbsoluteSiteUrl("/");

export const metadata: Metadata = {
  // metadataBase 缺失时仍保留不依赖绝对 URL 的 title/description，不编造生产 origin。
  ...(siteUrl ? { metadataBase: siteUrl } : {}),
  ...(homeUrl ? { alternates: { canonical: homeUrl } } : {}),
  title: {
    default: SITE_TITLE,
    template: "%s | Moment",
  },
  description: SITE_DESCRIPTION,
  applicationName: "Moment",
  keywords: ["Moment", "内容社区", "兴趣发现", "创作者", "推荐系统"],
  authors: [{ name: "Moment" }],
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    type: "website",
    locale: "zh_CN",
    siteName: "Moment",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    ...(homeUrl ? { url: homeUrl } : {}),
  },
  twitter: {
    card: "summary",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#fafafa",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // lang 与 colorScheme 在服务端稳定输出，避免 hydration 后才改变文档语义和表单主题。
  return (
    <html lang="zh-CN">
      <body>
        <SiteShell>{children}</SiteShell>
      </body>
    </html>
  );
}
