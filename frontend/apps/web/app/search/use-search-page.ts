/**
 * @file use-search-page.ts
 * @brief 搜索页 hook：关键词状态、防抖请求与历史写入。
 * @description 输入防抖触发搜索；成功后写本地历史并同步 URL 参数保持可分享。
 */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  cacheSnapshot,
  EMPTY_SNAPSHOT,
  getCachedSnapshot,
  MAX_QUERY_LENGTH,
  parseSearchSort,
  resolveSearchSnapshot,
  sortSearchResults,
} from "./search-model";
import type { SearchSnapshot, SearchSort } from "./types";

/** 构造 loading 态快照：清空旧结果，让 UI 立即切换到骨架屏。 */
function loadingSnapshot(query: string): SearchSnapshot {
  return {
    query,
    status: "loading",
    results: [],
    total: 0,
    degraded: false,
    apiError: "",
  };
}

/**
 * 快照状态机：URL query 变化 → 命中缓存直接采用 / 未命中发起搜索。
 * 竞态防护核心是 requestIdRef 代次号：每次新搜索自增，
 * 迟到的旧响应因代次不匹配被丢弃，不会覆盖新结果。
 */
function useSearchSnapshot(urlQuery: string) {
  // 惰性初始化：首帧即尝试从会话缓存恢复，避免"闪一下空态再加载"。
  const [snapshot, setSnapshot] = useState<SearchSnapshot>(
    () => getCachedSnapshot(urlQuery) ?? EMPTY_SNAPSHOT,
  );
  // 请求代次号：单调递增，只有最新代次的响应允许写入 state。
  const requestIdRef = useRef(0);
  // 记录最近一次已触发请求（或已采用缓存）的 query，用于去重。
  const lastSearchedQueryRef = useRef("");

  const resetSearch = useCallback(() => {
    // 推进代次会让飞行中的后端或本地响应失效，裸 `/search` 不会被旧结果重新填充。
    requestIdRef.current += 1;
    setSnapshot(EMPTY_SNAPSHOT);
  }, []);

  const doSearch = useCallback(async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    // 先自增拿本次代次，再进入 loading；此后任何并发搜索都会使本代次过期。
    const requestId = ++requestIdRef.current;
    setSnapshot(loadingSnapshot(trimmed));
    const nextSnapshot = await resolveSearchSnapshot(trimmed);
    // 竞态检查：响应返回时若已有更新的搜索启动，直接丢弃本次结果。
    if (requestId !== requestIdRef.current) return;
    cacheSnapshot(nextSnapshot);
    setSnapshot(nextSnapshot);
  }, []);

  useEffect(() => {
    // 分支一：query 被清空（如手动删掉 q 参数）→ 重置到发现页空态。
    if (!urlQuery) {
      lastSearchedQueryRef.current = "";
      resetSearch();
      return;
    }
    // 分支二：缓存里已有 ready 结果 → 直接采用，不发网络请求。
    const cached = getCachedSnapshot(urlQuery);
    if (cached?.status === "ready") {
      lastSearchedQueryRef.current = urlQuery;
      setSnapshot(cached);
      return;
    }
    // React Strict Mode 会重放 effect；同一 URL 不应重复请求。
    if (lastSearchedQueryRef.current === urlQuery) return;
    lastSearchedQueryRef.current = urlQuery;
    void doSearch(urlQuery);
  }, [doSearch, resetSearch, urlQuery]);

  return { snapshot, doSearch };
}

/**
 * 以 URL 的 q/sort 为搜索状态源，并隔离迟到请求。
 * 返回值只供当前路由视图消费，排序不会触发额外网络请求。
 */
export function useSearchPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // URL 是唯一事实源：读取时统一 trim 并截断到最大长度，防御异常链接。
  const urlQuery = (searchParams.get("q") || "")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
  // parseSearchSort 会把非法值归一到 relevance，无需在此校验。
  const urlSort = parseSearchSort(searchParams.get("sort"));
  // sort 先入本地 state 保证点击即时反馈，再由 effect 与 URL 对齐。
  const [sort, setSort] = useState<SearchSort>(urlSort);
  const { snapshot, doSearch } = useSearchSnapshot(urlQuery);

  // 浏览器前进/后退改变 sort 时同步本地 state，保持 UI 与 URL 一致。
  useEffect(() => setSort(urlSort), [urlSort]);

  /**
   * 当前应展示的快照：
   * 优先取缓存（可能已被其他入口更新），缓存未命中且 state 里
   * 的快照 query 匹配才使用，否则回退空态——防止展示陈旧关键词的结果。
   */
  const currentSnapshot =
    getCachedSnapshot(urlQuery) ??
    (snapshot.query === urlQuery ? snapshot : EMPTY_SNAPSHOT);
  // snapshotIsCurrent：快照确实对应当前 URL query，是 ready 判定的前提。
  const snapshotIsCurrent =
    Boolean(urlQuery) && currentSnapshot.query === urlQuery;
  // loading 两来源：快照尚未对齐（刚切词）或明确处于 loading 态。
  const loading =
    Boolean(urlQuery) &&
    (!snapshotIsCurrent || currentSnapshot.status === "loading");
  const ready = snapshotIsCurrent && currentSnapshot.status === "ready";
  // 非就绪一律给空数组，视图层无需再判空快照内部字段。
  const results = ready ? currentSnapshot.results : [];
  // useMemo 缓存排序结果：排序不变化时避免每次渲染重复计算。
  const sortedResults = useMemo(
    () => sortSearchResults(results, sort),
    [results, sort],
  );

  /** 点击标签即以该标签为关键词发起新搜索（整页导航，产生历史记录）。 */
  const handleTagClick = useCallback(
    (tag: string) => {
      router.push(`/search?q=${encodeURIComponent(tag)}`);
    },
    [router],
  );

  /**
   * 排序变更：
   * - 本地 setSort 即时更新 UI；
   * - 用原生 replaceState 而非 router.push：不触发 Next 导航、
   *   不重放搜索请求，也不在历史记录里留下每个排序的中间态；
   * - relevance 是默认值，从 URL 中删除而非写成 sort=relevance。
   */
  const handleSortChange = useCallback(
    (nextSort: SearchSort) => {
      // 原生 replaceState 保留结果壳层，也避免排序触发一次新的搜索请求。
      const params = new URLSearchParams(searchParams.toString());
      if (nextSort === "relevance") params.delete("sort");
      else params.set("sort", nextSort);
      setSort(nextSort);
      window.history.replaceState(
        window.history.state,
        "",
        `/search?${params.toString()}`,
      );
    },
    [searchParams],
  );

  return {
    query: urlQuery,
    hasQuery: urlQuery.length > 0,
    sort,
    snapshot: currentSnapshot,
    snapshotIsCurrent,
    loading,
    ready,
    results,
    sortedResults,
    retry: doSearch,
    handleTagClick,
    handleSortChange,
  };
}

/** 搜索页视图所消费的完整控制器类型。 */
export type SearchPageController = ReturnType<typeof useSearchPage>;
