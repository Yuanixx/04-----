/**
 * @file site-url.ts
 * @brief 站点绝对地址工具：canonical 与分享链接基址。
 * @description 从环境变量解析站点根地址并提供路径拼接；尾斜杠归一防止双斜杠 URL。
 */
// 站点 URL 是 SEO 绝对链接的唯一来源。服务端运行时优先 SITE_URL，静态/客户端
// 构建可用 NEXT_PUBLIC_SITE_URL；无效值返回 undefined，而不是回退 localhost。
function readSiteUrlValue(): string | undefined {
  return (
    process.env.SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    undefined
  );
}

/**
 * 解析并验证部署根 URL。
 *
 * 只允许 http(s)，拒绝凭证、query 和 hash；保留 pathname 作为反向代理 base path，
 * 并统一尾斜杠，使 metadata、robots 和 sitemap 使用同一个 origin/path 语义。
 */
export function getSiteUrl(): URL | undefined {
  const value = readSiteUrlValue();
  if (!value) return undefined;

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash)
      return undefined;
    url.pathname =
      url.pathname.replace(/\/+$/, "").replace(/\/{2,}/g, "/") || "/";
    return url;
  } catch {
    return undefined;
  }
}

/** 把站内 pathname 拼到可选 base path 下；未配置有效站点 URL 时省略绝对链接。 */
export function getAbsoluteSiteUrl(pathname: string): string | undefined {
  const siteUrl = getSiteUrl();
  if (!siteUrl) return undefined;

  const result = new URL(siteUrl);
  const prefix = siteUrl.pathname === "/" ? "" : siteUrl.pathname;
  // pathname 被视为站内路径而非完整 URL，去掉前导斜杠可阻止覆盖 basePath。
  const suffix = pathname === "/" ? "/" : `/${pathname.replace(/^\/+/, "")}`;
  result.pathname = `${prefix}${suffix}`;
  return result.origin === siteUrl.origin ? result.toString() : undefined;
}
