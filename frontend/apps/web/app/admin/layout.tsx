/**
 * @file layout.tsx
 * @brief 管理台入口布局：独立于主站外壳的最小容器。
 * @description 为 /admin 路由段提供独立布局（不套用站点导航），仅做居中容器与元信息声明；实际鉴权由管理台自身承担。
 */
import type { Metadata } from "next";
import { getAbsoluteSiteUrl } from "../site-url";

// 管理后台不是搜索落地页：即使配置了 canonical/OG URL，也明确 noindex/nofollow，
// 避免登录态或运营信息进入索引。URL 缺失时不回退到 localhost。
const adminUrl = getAbsoluteSiteUrl("/admin");

export const metadata: Metadata = {
  title: "管理后台",
  ...(adminUrl ? { alternates: { canonical: adminUrl } } : {}),
  ...(adminUrl ? { openGraph: { url: adminUrl } } : {}),
  robots: {
    index: false,
    follow: false,
  },
};

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Route layout 只承载 metadata，视觉壳由客户端管理页负责。
  return children;
}
