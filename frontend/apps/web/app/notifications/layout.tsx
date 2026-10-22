/**
 * @file layout.tsx
 * @brief 通知页布局：标题栏与容器。
 * @description 为 /notifications 路由段提供布局与页面标题；内容渲染由 page 承担。
 */
/**
 * 通知页路由布局（App Router layout 约定）。
 * 只声明 SEO metadata；通知列表的数据获取在 page 层完成。
 */
import type { Metadata } from "next";
// 读取部署域名拼绝对 URL；本地开发拿不到域名时返回空串。
import { getAbsoluteSiteUrl } from "../site-url";

// 通知内容与当前账号绑定，必须 noindex/nofollow；绝不生成 localhost canonical。
const notificationsUrl = getAbsoluteSiteUrl("/notifications");

/**
 * metadata 说明：
 * - robots 双 no：通知含用户隐私数据，禁止被收录或顺链爬取；
 * - canonical/openGraph 条件展开：仅在有部署域名时输出规范地址，
 *   防止预览环境的 localhost 泄漏进线上 HTML。
 */
export const metadata: Metadata = {
  title: "通知",
  ...(notificationsUrl ? { alternates: { canonical: notificationsUrl } } : {}),
  ...(notificationsUrl ? { openGraph: { url: notificationsUrl } } : {}),
  robots: {
    index: false,
    follow: false,
  },
};

/** 透传 children：通知页复用全局导航，无独享布局结构。 */
export default function NotificationsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
