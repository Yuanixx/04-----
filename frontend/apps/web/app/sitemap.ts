/**
 * @file sitemap.ts
 * @brief sitemap.xml 生成：Next Metadata Route。
 * @description 枚举公开可达的静态路由；动态笔记页按需补充，避免暴露私密内容。
 */
import type { MetadataRoute } from "next";
import { getAbsoluteSiteUrl } from "./site-url";

// 只列无需身份且具备稳定 canonical 的公共入口；详情页在没有真实索引数据源前
// 不凭空枚举。返回空数组优于输出 localhost 或无法访问的绝对 URL。
const PUBLIC_ROUTES = ["/", "/search"];

// SITE_URL 是服务端运行时配置，因此 sitemap 不能在构建阶段静态冻结。
export const dynamic = "force-dynamic";

/** 根据部署 base path 生成站点地图条目。 */
export default function sitemap(): MetadataRoute.Sitemap {
  const urls = PUBLIC_ROUTES.map((route) => getAbsoluteSiteUrl(route));
  if (urls.some((url) => !url)) return [];

  return PUBLIC_ROUTES.map((route, index) => ({
    url: urls[index] as string,
    changeFrequency: route === "/" ? "daily" : "weekly",
    priority: route === "/" ? 1 : 0.7,
  }));
}
