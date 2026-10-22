/**
 * @file use-note-navigation.ts
 * @brief 导航 hook：返回、作者主页与相关笔记跳转封装。
 * @description 集中处理路由跳转与滚动复位；避免散落的 router 调用难以追踪。
 */
/**
 * 详情页返回导航：从 URL 参数还原来源（搜索页/发现页），决定"返回"去哪里。
 * 核心难点是区分站内历史与直接打开——直接刷新/外链进入时 history.back()
 * 会离开站点，必须 replace 到 fallbackHref 而不是 back()。
 */
import { useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { NoteNavigationContext } from "./types";

/** 解析 ?from&q&sort 为导航上下文；sort 白名单校验，非法值回退 relevance。 */
function buildNavigationContext(
  searchParams: ReturnType<typeof useSearchParams>,
): NoteNavigationContext {
  const from = (searchParams.get("from") || "").trim();
  const query = (searchParams.get("q") || "").trim().slice(0, 100);
  const rawSort = searchParams.get("sort");
  const sort =
    rawSort === "latest" || rawSort === "popular" ? rawSort : "relevance";
  const fallbackParams = new URLSearchParams();
  if (query) fallbackParams.set("q", query);
  if (sort !== "relevance") fallbackParams.set("sort", sort);
  const cameFromSearch = from === "search" || from === "/search";
  const fallbackHref = cameFromSearch
    ? `/search${fallbackParams.size ? `?${fallbackParams.toString()}` : ""}`
    : "/";

  const detailParams = new URLSearchParams();
  if (from) detailParams.set("from", from);
  if (query) detailParams.set("q", query);
  if (sort !== "relevance") detailParams.set("sort", sort);
  return {
    fallbackHref,
    detailContext: detailParams.size ? `?${detailParams.toString()}` : "",
  };
}

/**
 * 判断是否存在可安全回退的站内历史。
 * Next.js 客户端导航不产生新的 navigation entry，因此用"初始 URL 与当前 URL
 * 是否同源且不同路径"近似判断客户端跳转；再辅以同源 referrer 兜底。
 * 任一探测异常都按无历史处理，宁可 replace 也不把用户退到站外。
 */
function hasInternalHistory(): boolean {
  const [navigation] = performance.getEntriesByType("navigation");
  let clientNavigation = false;
  try {
    const initialUrl = navigation?.name ? new URL(navigation.name) : null;
    clientNavigation = Boolean(
      initialUrl?.origin === window.location.origin &&
      (initialUrl.pathname !== window.location.pathname ||
        initialUrl.search !== window.location.search),
    );
  } catch {
    clientNavigation = false;
  }

  let sameOriginReferrer = false;
  try {
    sameOriginReferrer = Boolean(
      document.referrer &&
      new URL(document.referrer).origin === window.location.origin,
    );
  } catch {
    sameOriginReferrer = false;
  }
  return window.history.length > 1 && (clientNavigation || sameOriginReferrer);
}

export function useNoteNavigation() {
  const router = useRouter();
  const context = buildNavigationContext(useSearchParams());
  const goBack = useCallback(() => {
    if (hasInternalHistory()) router.back();
    else router.replace(context.fallbackHref);
  }, [context.fallbackHref, router]);
  return { ...context, goBack };
}
