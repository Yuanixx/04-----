/**
 * @file site-shell.tsx
 * @brief 站点外壳组件：顶栏、导航与内容区的组合。
 * @description 登录态驱动的导航差异（登录/发布入口）；滚动时顶栏吸顶。
 */
"use client";

// 站点壳层负责两种导航上下文：发现流相关路由使用持久化的 DiscoveryShell，
// 其余路由使用带导航栏的普通布局。pathname 是唯一分流依据，客户端路由切换
// 时只替换 children，从而保留发现页的滚动、筛选和推荐上下文。导航项在渲染时
// 结合认证状态和 ADMIN 角色裁剪；退出操作先清理凭证，再把用户送回登录页。

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/hooks/useAuth";
import { DiscoveryShell } from "./discovery-shell";

const NAV_ITEMS = [
  { href: "/", label: "首页" },
  { href: "/search", label: "发现" },
  { href: "/publish", label: "发布" },
  { href: "/admin", label: "管理", desktopOnly: true, adminOnly: true },
] as const;

/** 全站品牌入口；独立组件保持普通壳与未来错误页复用一致。 */
function Brand() {
  return (
    <Link
      href="/"
      className="group flex items-center gap-2.5"
      aria-label="Moment 首页"
    >
      <span className="flex size-9 items-center justify-center rounded-xl bg-primary text-sm font-bold text-white shadow-sm transition-shadow group-hover:shadow-md">
        M
      </span>
      <span className="hidden text-lg font-bold text-primary sm:block">
        Moment
      </span>
    </Link>
  );
}

/** 普通路由头部；认证水合完成前不展示可能错误的用户资料。 */
function SiteHeader({ pathname }: { pathname: string }) {
  const { user, isAuthenticated, loading, logout } = useAuth();
  const router = useRouter();
  const isAdmin = user?.role === "ADMIN";

  return (
    <header className="sticky top-0 z-50 border-b border-border bg-white/90 backdrop-blur-lg">
      <div className="page-container flex h-16 items-center justify-between">
        <Brand />

        <nav className="flex items-center gap-1 sm:gap-2" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            if ("adminOnly" in item && item.adminOnly && !isAdmin) return null;
            const active =
              item.href === "/"
                ? pathname === "/"
                : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`${"desktopOnly" in item && item.desktopOnly ? "hidden sm:inline-flex" : "inline-flex"} rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "bg-primary-light text-primary"
                    : "text-text-secondary hover:bg-gray-100 hover:text-text-primary"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
          <span
            className="mx-1 hidden h-6 w-px bg-gray-200 sm:block"
            aria-hidden="true"
          />
          {!loading && isAuthenticated && user ? (
            <>
              <Link
                href={`/profile/${user.id}`}
                className="inline-flex max-w-[9rem] items-center truncate rounded-lg px-3 py-2 text-sm font-medium text-text-secondary hover:bg-gray-100 hover:text-text-primary"
              >
                {user.nickname || `用户${user.id}`}
              </Link>
              <button
                type="button"
                onClick={async () => {
                  await logout();
                  router.push("/login");
                }}
                className="btn btn-secondary !px-4 !py-2 text-sm"
              >
                退出
              </button>
            </>
          ) : (
            <>
              <Link
                href="/login"
                className="btn btn-primary !px-4 !py-2 text-sm"
              >
                登录
              </Link>
              <Link
                href="/login?mode=register"
                className="hidden items-center justify-center rounded-lg border border-border bg-white px-4 py-2 text-sm text-text-primary transition-colors hover:bg-neutral sm:inline-flex"
              >
                注册
              </Link>
            </>
          )}
        </nav>
      </div>
    </header>
  );
}

/** 按 pathname 选择持久发现壳或普通站点壳，不参与具体页面数据加载。 */
export function SiteShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  // 发现流、搜索和详情共用同一个持久壳；客户端切换路由时只替换内容区。
  if (
    pathname === "/" ||
    pathname.startsWith("/search") ||
    pathname.startsWith("/note/") ||
    pathname.startsWith("/publish") ||
    pathname.startsWith("/profile/") ||
    pathname.startsWith("/notifications")
  ) {
    return <DiscoveryShell>{children}</DiscoveryShell>;
  }

  return (
    <>
      <SiteHeader pathname={pathname} />
      <main className="page-container py-6">{children}</main>
    </>
  );
}
