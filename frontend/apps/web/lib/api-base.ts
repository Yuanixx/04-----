/**
 * @file api-base.ts
 * @brief API 基址解析：后端服务地址的环境变量读取与归一。
 * @description SSR 与浏览器两侧统一的后端根地址来源；尾斜杠归一，缺省回退本机开发地址。
 */
// 前后端统一 API 基址：浏览器默认走 Next 同源代理，避免把电脑的
// localhost/127.0.0.1 暴露给手机；服务端渲染仍可通过 BACKEND_ORIGIN 直连后端。
// 可用 NEXT_PUBLIC_API_URL 覆盖（完整到 /api/v1，支持相对路径）。

// 该函数在模块加载和请求构造阶段都保持纯函数：去掉末尾斜杠后，service 可以
// 直接拼接 /feed、/notes 等路径而不会产生双斜杠。环境变量只在构建/运行时读取，
// 因此 E2E 可通过注入不同 origin 验证代理，而不需要改动各业务 service。

export const DEFAULT_API_BASE = "/api/v1";
const SERVER_API_ORIGIN = "http://localhost:8082";

export function getApiBase(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!configured) {
    if (typeof window === "undefined") {
      const serverOrigin =
        process.env.BACKEND_ORIGIN?.trim() || SERVER_API_ORIGIN;
      return `${serverOrigin.replace(/\/+$/, "")}/api/v1`;
    }
    return DEFAULT_API_BASE;
  }

  // 相对路径对 browser 是同源请求；SSR 没有浏览器 origin，需要补成后端绝对地址。
  if (configured.startsWith("/") && typeof window === "undefined") {
    const serverOrigin =
      process.env.BACKEND_ORIGIN?.trim() || SERVER_API_ORIGIN;
    return `${serverOrigin.replace(/\/+$/, "")}${configured}`.replace(
      /\/+$/,
      "",
    );
  }
  return configured.replace(/\/+$/, "");
}
