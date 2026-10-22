/**
 * @file discovery-shell.tsx
 * @brief 站点发现壳组件：底部导航与页面容器的全局框架。
 * @description 承载主导航高亮与内容区滚动容器；所有主站路由共用此外壳。
 */
"use client";

// 发现壳为首页、搜索和详情提供一致的顶部搜索栏、移动底栏与内容容器。
// 搜索表单只负责把用户输入编码进 URL，实际结果由路由页面读取 searchParams；
// 这样前进/后退可恢复状态，且壳层不会因页面数据加载而重复请求。滚动和认证
// 相关监听均限定在客户端 effect 内，并在卸载时清理，避免跨路由残留副作用。

import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Bell, House, LogOut, Plus, Search, UserRound, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/hooks/useAuth";

type NavIconName = "home" | "search" | "plus" | "bell" | "user";

interface NavItem {
  key: string;
  label: string;
  href: string;
  icon: NavIconName;
}

function getNavItems(userId?: number | null): NavItem[] {
  const profileHref = userId ? `/profile/${userId}` : "/login";
  return [
    { key: "home", label: "首页", href: "/", icon: "home" },
    { key: "search", label: "发现", href: "/search", icon: "search" },
    { key: "publish", label: "发布", href: "/publish", icon: "plus" },
    {
      key: "notifications",
      label: "通知",
      href: userId ? "/notifications" : "/login",
      icon: "bell",
    },
    { key: "profile", label: "我的", href: profileHref, icon: "user" },
  ];
}

function NavIcon({ icon, active }: { icon: NavIconName; active: boolean }) {
  const className = `size-5 shrink-0 ${active ? "text-primary" : "text-text-secondary"}`;
  const strokeWidth = active ? 2.5 : 1.5;
  const common = { className, strokeWidth, "aria-hidden": true } as const;
  switch (icon) {
    case "home":
      return <House {...common} />;
    case "search":
      return <Search {...common} />;
    case "plus":
      return <Plus {...common} />;
    case "bell":
      return <Bell {...common} />;
    case "user":
      return <UserRound {...common} />;
  }
}

function Sidebar({
  items,
  activeKey,
}: {
  items: NavItem[];
  activeKey: string;
}) {
  return (
    <aside className="hidden shrink-0 border-r border-border bg-neutral lg:sticky lg:top-0 lg:flex lg:h-dvh lg:w-[200px] lg:flex-col lg:px-4 lg:pt-5">
      <div className="mb-6 flex h-10 shrink-0 items-center px-3">
        <Link
          href="/"
          className="flex items-center gap-2.5"
          aria-label="Moment 首页"
        >
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary text-sm font-bold text-white shadow-sm">
            M
          </span>
          <span className="text-lg font-bold tracking-tight text-primary">
            Moment
          </span>
        </Link>
      </div>

      <nav className="flex-1" aria-label="发现页导航">
        {items.map((item) => {
          const active = item.key === activeKey;
          return (
            <Link
              key={item.key}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`mb-1 flex h-12 w-full items-center gap-3 rounded-xl px-4 text-sm transition-colors ${active ? "bg-primary-light font-semibold text-primary" : "text-text-primary hover:bg-black/[0.035]"}`}
            >
              <NavIcon icon={item.icon} active={active} />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      <div className="shrink-0 border-t border-border px-3 pb-5 pt-4">
        <p className="text-[10px] leading-relaxed text-gray-400">
          内容社区 · 根据你的浏览、点赞与关注推荐
        </p>
        <p className="mt-1 text-[10px] text-gray-400">Moment © 2026</p>
      </div>
    </aside>
  );
}

function DiscoveryTopBar({
  userId,
  nickname,
}: {
  userId?: number;
  nickname?: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { isAuthenticated, logout } = useAuth();
  const carriesSearchContext =
    pathname.startsWith("/search") || pathname.startsWith("/note/");
  const initialQuery = carriesSearchContext
    ? (searchParams.get("q") || "").slice(0, 100)
    : "";
  const [query, setQuery] = useState(initialQuery);
  const lastInitialQueryRef = useRef(initialQuery);

  useEffect(() => {
    // 只在 URL 查询真实变化时同步输入框。不能在首次 mount 无条件 setQuery，否则
    // WebKit 中用户刚输入的受控值可能被较晚执行的 effect 清空。
    if (lastInitialQueryRef.current === initialQuery) return;
    lastInitialQueryRef.current = initialQuery;
    setQuery(initialQuery);
  }, [initialQuery]);

  const navigateToSearch = (value: string) => {
    // 统一按钮、form submit 和 Enter 三个入口，确保编码与空查询行为完全一致。
    const trimmed = value.trim();
    router.push(
      trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search",
    );
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get("q");
    navigateToSearch(typeof value === "string" ? value : "");
  };

  const clearSearch = () => {
    setQuery("");
    if (pathname.startsWith("/search")) router.push("/search");
  };

  const handleLogout = async () => {
    await logout();
    router.push("/login");
  };

  return (
    <header className="discovery-header">
      <Link
        href="/"
        className="discovery-mobile-brand"
        aria-label="Moment 首页"
      >
        M
      </Link>

      <form onSubmit={handleSubmit} className="discovery-search" role="search">
        <Search
          className="size-4 shrink-0 text-text-tertiary"
          strokeWidth={1.8}
          aria-hidden="true"
        />
        <input
          type="text"
          inputMode="search"
          role="searchbox"
          name="q"
          maxLength={100}
          value={query}
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            // IME 组词阶段的 Enter 仅确认候选，不应提前导航；直接读取 currentTarget
            // 避免 requestSubmit 在移动 WebKit 的受控输入事件队列中拿到旧值。
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            navigateToSearch(event.currentTarget.value);
          }}
          aria-label="搜索笔记、用户、标签"
          placeholder="搜索感兴趣的内容"
          className="h-10 min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary"
        />
        {query && (
          <button
            type="button"
            onClick={clearSearch}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-tertiary hover:bg-gray-200 hover:text-text-primary"
            aria-label="清除搜索"
            title="清除搜索"
          >
            <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
          </button>
        )}
        <button
          type="submit"
          className="shrink-0 px-1 text-sm font-semibold text-primary hover:text-primary-dark"
        >
          搜索
        </button>
      </form>

      {userId && isAuthenticated ? (
        <div className="ml-3 flex shrink-0 items-center gap-1.5">
          <Link
            href={`/profile/${userId}`}
            className="hidden max-w-[8rem] truncate rounded-lg px-2 py-2 text-sm font-medium text-primary hover:bg-primary-50 sm:block"
          >
            {nickname || `用户${userId}`}
          </Link>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="flex min-h-10 items-center gap-1.5 rounded-lg px-2.5 text-sm text-text-secondary transition-colors hover:bg-gray-100 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label="退出"
            title="退出登录"
          >
            <LogOut className="size-4" strokeWidth={1.8} aria-hidden="true" />
            <span className="hidden sm:inline">退出</span>
          </button>
        </div>
      ) : (
        <Link
          href="/login"
          className="ml-4 hidden shrink-0 text-sm font-medium text-primary hover:text-primary-dark sm:block"
        >
          登录
        </Link>
      )}
    </header>
  );
}

function MobileNav({
  items,
  activeKey,
}: {
  items: NavItem[];
  activeKey: string;
}) {
  const visibleItems = items.filter((item) =>
    ["home", "search", "publish", "notifications", "profile"].includes(
      item.key,
    ),
  );
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-40 grid h-[calc(56px+env(safe-area-inset-bottom))] grid-cols-5 border-t border-border bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-lg lg:hidden"
      aria-label="移动端导航"
    >
      {visibleItems.map((item) => {
        const active = item.key === activeKey;
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${active ? "text-primary" : "text-text-secondary"}`}
          >
            <NavIcon icon={item.icon} active={active} />
            <span>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

export function DiscoveryShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { user, isAuthenticated } = useAuth();
  const items = getNavItems(isAuthenticated ? user?.id : null);
  const ownProfilePath =
    isAuthenticated && user?.id ? `/profile/${user.id}` : "";
  const activeKey = pathname.startsWith("/search")
    ? "search"
    : pathname.startsWith("/publish")
      ? "publish"
      : pathname.startsWith("/notifications")
        ? "notifications"
        : pathname === ownProfilePath
          ? "profile"
          : pathname === "/" || pathname.startsWith("/note/")
            ? "home"
            : "";

  return (
    <div className="flex min-h-dvh bg-neutral" data-testid="discovery-shell">
      <Sidebar items={items} activeKey={activeKey} />
      <div className="min-w-0 flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] lg:pb-0">
        <Suspense
          fallback={
            <div
              className="h-16 border-b border-border bg-white"
              aria-label="正在加载搜索栏"
            />
          }
        >
          <DiscoveryTopBar
            userId={isAuthenticated ? user?.id : undefined}
            nickname={user?.nickname}
          />
        </Suspense>
        {children}
      </div>
      <MobileNav items={items} activeKey={activeKey} />
    </div>
  );
}
