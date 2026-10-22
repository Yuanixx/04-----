/**
 * @file use-progressive-feed.ts
 * @brief 渐进式加载 hook：触底加载更多与加载态节流。
 * @description IntersectionObserver 触发加载；进行中的请求去重防止重复翻页。
 */
"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { FEED_PAGE_SIZE } from "./feed-model";
import type { FeedNote } from "./feed-types";

/**
 * 信息流渐进加载策略 hook（useProgressiveFeed）。
 *
 * 页面角色：CategoryFeed 的“本地切片 + 远程翻页”两级加载调度器。
 *
 * 上游：notes（分类过滤后的完整数组）、remoteHasMore/loadMore（use-feed-state 提供）。
 * 下游：visibleNotes/sentinelRef/hasMore/reset 返回给 CategoryFeed 渲染与哨兵挂载。
 *
 * 关键设计决策：优先零成本放大本地窗口（displayCount += PAGE_SIZE），
 * 本地耗尽后才把同一个哨兵转交给远程 loadMore；rootMargin 400px 提前预取，
 * 用户滚到哨兵前请求已在途，掩盖网络延迟。
 *
 * 特殊约束：loadMore 经 useEffectEvent 包装——回调身份变化不重建 observer，
 * 仍能读到最新闭包；切分类必须调用 reset 收回窗口。
 */

/**
 * 管理可见窗口与无限滚动哨兵。
 *
 * @param notes - 当前分类下完整候选数组（可能远大于首屏展示量）。
 * @param remoteHasMore - 远端是否还有下一页（来自分页状态机）。
 * @param loadMore - 请求下一页的异步回调；内部自带防重入，重复触发安全。
 * @returns visibleNotes 为切片后的可见列表；sentinelRef 须绑定到列表底部
 *          哨兵元素；reset 在切换分类时把窗口收回首屏大小。
 * @sideeffect 注册 IntersectionObserver（rootMargin 400px），effect 清理时 disconnect。
 */
export function useProgressiveFeed(
  notes: FeedNote[],
  remoteHasMore: boolean,
  loadMore: () => Promise<void>,
) {
  // 首屏只渲染一页：SSR 注入的全量数组不直接进 DOM，控制首屏 DOM 规模。
  const [displayCount, setDisplayCount] = useState(FEED_PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const localHasMore = displayCount < notes.length;
  // 本地窗口未耗尽 OR 远端仍有数据，二者任一成立就继续观察哨兵。
  const hasMore = localHasMore || remoteHasMore;
  const visibleNotes = notes.slice(0, displayCount);
  // useEffectEvent 把最新 loadMore 存进可在 effect 内安全调用的引用：
  // 回调身份每次渲染都变，若直接进依赖会反复 teardown/重建 observer。
  const requestNextPage = useEffectEvent(loadMore);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore) return undefined;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          if (localHasMore) {
            // 本地还有存货：同步扩窗即可，不发网络请求，滚动零延迟。
            setDisplayCount((count) =>
              Math.min(count + FEED_PAGE_SIZE, notes.length),
            );
          } else {
            // 本地耗尽：同一哨兵转交远程翻页；void 表示刻意不等待 Promise。
            void requestNextPage();
          }
        }
      },
      // 400px ≈ 提前一屏半开始加载：太小会在哨兵可见后才发请求出现空窗，
      // 太大则过度预取浪费流量。
      { rootMargin: "400px" },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
    // localHasMore 变化（分支切换）与 notes.length 变化（切分类）都必须重挂 observer，
    // 否则闭包里的分支判断会停留在旧状态。
  }, [hasMore, localHasMore, notes.length]);

  return {
    hasMore,
    visibleNotes,
    sentinelRef,
    // 切 Tab 后窗口回到一页大小，与新过滤结果对齐，避免一次性渲染全部分类卡片。
    reset: () => setDisplayCount(FEED_PAGE_SIZE),
  };
}
