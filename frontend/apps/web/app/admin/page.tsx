/**
 * @file page.tsx
 * @brief 管理台跳转页：重定向或嵌入外部管理应用。
 * @description 读取 admin-app-url 解析的管理台地址并引导跳转；未配置时渲染提示文案，保持与主站样式解耦。
 */
/**
 * 旧管理后台入口：服务端组件，渲染前即执行重定向。
 * 不输出任何 UI——redirect 抛出的 NEXT_REDIRECT 会在 RSC 渲染阶段被框架接管。
 */
import { redirect } from "next/navigation";
import { getAdminAppUrl } from "./admin-app-url";

// ADMIN_APP_URL 是部署运行时配置，不能在 next build 阶段冻结进静态重定向。
// force-dynamic：每次请求都重新读取环境变量，保证各环境指向各自的 Admin 域名。
export const dynamic = "force-dynamic";

/** 将旧入口统一导向独立 Vite Admin，避免两套运营界面继续产生行为漂移。 */
export default function AdminRedirectPage(): never {
  // 返回类型 never：redirect 永不正常返回，类型层面即表达"本页无渲染产物"。
  redirect(getAdminAppUrl());
}
