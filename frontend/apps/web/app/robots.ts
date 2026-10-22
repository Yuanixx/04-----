/**
 * @file robots.ts
 * @brief robots.txt 生成：Next Metadata Route。
 * @description 声明爬虫规则与 sitemap 地址；管理后台路径禁止收录。
 */
/**
 * robots.txt 生成路由（robots）。
 *
 * 页面角色：App Router metadata 约定文件，输出站点级爬虫规则 /robots.txt。
 *
 * 上游：SITE_URL 环境变量（经 site-url.getAbsoluteSiteUrl 解析）。
 * 下游：搜索引擎爬虫；同时是 sitemap.xml 的发现入口。
 *
 * 关键设计决策：dynamic = "force-dynamic" 使该路由按请求时环境生成，
 * 部署平台可在不重建前端包的情况下注入/更换 SITE_URL。
 *
 * 特殊约束：disallow 仅限 /api/——页面均为公开内容，不做精细目录管控；
 * 收紧规则前需评估对 SEO 收录的影响。
 */
import type { MetadataRoute } from "next";
import { getAbsoluteSiteUrl } from "./site-url";

// 强制按运行时环境生成，部署平台可在不重建前端包时注入 SITE_URL。
export const dynamic = "force-dynamic";

/**
 * 允许抓取公共页面、阻止 API 路径，并在域名有效时关联 sitemap。
 *
 * @returns MetadataRoute.Robots；getAbsoluteSiteUrl 返回空（未配置 SITE_URL）时
 *          省略 sitemap 字段而不是输出无效绝对地址。
 */
export default function robots(): MetadataRoute.Robots {
  const sitemapUrl = getAbsoluteSiteUrl("/sitemap.xml");

  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/api/"],
    },
    // 条件展开：未配置域名时不写死错误链接，宁缺毋错。
    ...(sitemapUrl ? { sitemap: sitemapUrl } : {}),
  };
}
