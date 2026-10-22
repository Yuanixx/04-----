/**
 * @file layout.tsx
 * @brief 登录页布局：窄幅卡片容器。
 * @description 为 /login 路由段提供独立布局（无站点导航干扰），聚焦登录表单呈现。
 */
/**
 * 登录/注册页路由布局（App Router layout 约定）。
 * 只声明 SEO metadata；表单逻辑在 page 层，与布局无关。
 */
import type { Metadata } from "next";
// 读取部署域名拼绝对 URL；本地开发拿不到域名时返回空串。
import { getAbsoluteSiteUrl } from "../site-url";

// 登录页可分享标题但不应被搜索引擎收录；canonical 只在部署域名有效时输出。
const loginUrl = getAbsoluteSiteUrl("/login");

/**
 * metadata 说明：
 * - robots 双 no：登录页无内容价值且涉及账号安全，禁止收录与顺链爬取；
 * - canonical/openGraph 条件展开：保证线上输出规范地址，
 *   本地/预览环境则整体缺省，不产生 localhost 链接。
 */
export const metadata: Metadata = {
  title: "登录或注册",
  description: "登录或注册 Moment，继续发现感兴趣的内容。",
  ...(loginUrl ? { alternates: { canonical: loginUrl } } : {}),
  ...(loginUrl ? { openGraph: { url: loginUrl } } : {}),
  robots: {
    index: false,
    follow: false,
  },
};

/** 透传 children：登录页为独立全屏流程，不需要额外包裹结构。 */
export default function LoginLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
