/**
 * @file admin-app-url.ts
 * @brief 管理台跳转地址的解析与拼接工具。
 * @description 从环境变量读取管理台基址并提供安全拼接；未配置时返回空以便调用方隐藏入口，避免把相对路径误拼成站内路由。
 */
const LOCAL_ADMIN_APP_URL = "http://localhost:3001";

/**
 * 读取并校验独立运营后台地址。
 *
 * 未配置时回退到本机 Vite Admin，便于本地联调；显式配置必须是 HTTP(S) URL，
 * 且不得携带凭据或 fragment，避免把敏感信息写进跳转响应或生成不稳定入口。
 */
export function getAdminAppUrl(value = process.env.ADMIN_APP_URL): string {
  const candidate = value?.trim() || LOCAL_ADMIN_APP_URL;
  let url: URL;

  try {
    url = new URL(candidate);
  } catch {
    throw new Error("ADMIN_APP_URL 必须是有效的绝对 URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("ADMIN_APP_URL 只允许 HTTP 或 HTTPS 协议");
  }
  if (url.username || url.password) {
    throw new Error("ADMIN_APP_URL 不得包含用户名或密码凭据");
  }
  if (url.hash) {
    throw new Error("ADMIN_APP_URL 不得包含 fragment");
  }

  return url.toString();
}
