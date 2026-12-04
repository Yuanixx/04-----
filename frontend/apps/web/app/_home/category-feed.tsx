/**
 * @file category-feed.tsx
 * @brief 分类信息流组件：指定类目下的笔记流。
 * @description 响应类目切换重新拉取首屏；类目无内容时渲染空态引导切换。
 */
"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { SearchX } from "lucide-react";
import { CategoryTabs } from "./category-tabs";
import { FeedCard } from "./feed-card";
import { filterFeedNotes } from "./feed-model";
import type { FeedNote, FeedSource } from "./feed-types";
import { useExposureReporter } from "./use-exposure-reporter";
import { useFeedState } from "./use-feed-state";
import { useProgressiveFeed } from "./use-progressive-feed";

/**
 * 首页推荐信息流容器（CategoryFeed）——首页 _home 的唯一客户端组合边界。
 *
 * 页面角色：接收 RSC 注入的预览数据与精选区 slot，组装状态条、分类 Tab、
 * 瀑布流网格与无限滚动哨兵。
 *
 * 上游：initialNotes 来自服务端组件预取；featured 为精选轮播 ReactNode；
 * 分页/来源状态来自 use-feed-state，渐进窗口来自 use-progressive-feed。
 * 下游：FeedCard 列表、CategoryTabs、FeedStatus/EmptyFeed/FeedSentinel 子视图。
 *
 * 关键设计决策：分类过滤在客户端内存完成（filterFeedNotes），切 Tab 零网络请求；
 * 过滤与渐进窗口两层职责分离，可独立测试与复用。
 *
 * 特殊约束：切 Tab 必须调用 progressive.reset() 收回窗口，否则上一分类残留的
 * 大 displayCount 会一次性渲染新分类全部卡片。
 */

/**
 * 组装首页信息流：状态条 -> 精选区 -> 分类 Tab -> 瀑布流 -> 加载哨兵。
 *
 * @param initialNotes - 服务端预取的预览笔记（readonly；hook 内部会拷贝留档）。
 * @param featured - 精选推荐区（FeaturedRecommendations）插槽内容，原样渲染在 Tab 之前。
 * @returns 客户端信息流区块；网络副作用全部收敛在两个 hook 内部。
 */
export function CategoryFeed({
  initialNotes,
  featured,
}: {
  initialNotes: readonly FeedNote[];
  featured: ReactNode;
}) {
  // 默认落在“推荐”Tab，与 FEED_TABS 首项 key 对应。
  const [activeTab, setActiveTab] = useState("recommend");
  const feed = useFeedState(initialNotes);
  // 瀑布流容器：可视曝光观测的根节点（卡片带 data-exposure-note-id）。
  const gridRef = useRef<HTMLDivElement>(null);
  // 只上报真正进入可视区的卡片；匿名/降级态由 hook 内部短路。
  useExposureReporter(feed.sessionId, gridRef);
  // 过滤是 O(n) 遍历，useMemo 缓存避免每次渲染重算。
  const filteredNotes = useMemo(
    () => filterFeedNotes(feed.notes, activeTab),
    [activeTab, feed.notes],
  );
  const progressive = useProgressiveFeed(
    filteredNotes,
    feed.hasMore,
    feed.loadMore,
  );

  /**
   * Tab 切换入口：除更新过滤键外必须重置渐进窗口，
   * 防止旧分类的大窗口泄漏到新分类造成一次性全量渲染。
   */
  function changeTab(key: string) {
    setActiveTab(key);
    progressive.reset();
  }

  return (
    <>
      {/* 降级提示置顶：用户第一眼就能感知当前数据来源是否异常。 */}
      <FeedStatus source={feed.source} />
      {featured}
      <section aria-label="推荐内容">
        <CategoryTabs activeTab={activeTab} onChange={changeTab} />
        <div className="mx-auto w-full max-w-[1564px] px-3 py-4 sm:px-6 lg:px-8">
          <div
            ref={gridRef}
            className="discovery-masonry"
            data-testid="feed-grid"
          >
            {progressive.visibleNotes.map((note) => (
              <FeedCard key={note.id} note={note} />
            ))}
          </div>
        </div>
        {/* 空态仅在“过滤后为空”时出现；加载中的空列表由哨兵区表达，二者互斥。 */}
        {progressive.visibleNotes.length === 0 && <EmptyFeed />}
        <FeedSentinel
          sentinelRef={progressive.sentinelRef}
          loading={feed.loading || feed.loadingMore}
          hasMore={progressive.hasMore}
          hasVisibleNotes={progressive.visibleNotes.length > 0}
        />
      </section>
    </>
  );
}

/**
 * 数据来源降级提示条。
 * mock（网络失败回退热门）用醒目 amber 警示；cold-start（新用户冷启动）
 * 用弱化灰字解释个性化机制；api/preview 正常态不渲染任何内容。
 */
function FeedStatus({ source }: { source: FeedSource }) {
  if (source === "mock") {
    return (
      // role=status 让读屏器主动播报降级，避免用户误以为内容缺失是 bug。
      <div
        className="mx-3 mt-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 sm:mx-5"
        role="status"
      >
        个性化服务暂时不可用，已为你切换到热门内容
      </div>
    );
  }
  if (source === "cold-start") {
    return (
      <p
        className="px-4 pt-3 text-center text-xs text-text-tertiary"
        role="status"
      >
        先从全站热门开始，浏览和互动后推荐会逐渐个性化
      </p>
    );
  }
  return null;
}

/** 分类过滤后无内容的空态区；引导语暗示切换分类，降低直接跳出。 */
function EmptyFeed() {
  return (
    <div className="flex min-h-64 flex-col items-center justify-center px-6 text-center">
      <span
        className="mb-3 flex size-12 items-center justify-center rounded-full bg-primary-light text-primary"
        aria-hidden="true"
      >
        <SearchX className="size-5" />
      </span>
      <p className="font-medium text-text-primary">这个分类暂时没有内容</p>
      <p className="mt-1 text-sm text-text-secondary">
        换个分类看看，新的灵感正在路上。
      </p>
    </div>
  );
}

/**
 * 无限滚动哨兵 + 列表状态脚注。
 *
 * @param sentinelRef - useProgressiveFeed 观察的目标元素，必须始终渲染在列表末尾。
 * @param loading - 首屏或翻页请求进行中，显示 spinner。
 * @param hasMore - false 且已有内容时显示“没有更多了”终止标识。
 * @param hasVisibleNotes - 区分“空列表不渲染脚注”与“有内容的终止态”。
 */
function FeedSentinel({
  sentinelRef,
  loading,
  hasMore,
  hasVisibleNotes,
}: {
  sentinelRef: React.RefObject<HTMLDivElement | null>;
  loading: boolean;
  hasMore: boolean;
  hasVisibleNotes: boolean;
}) {
  return (
    // aria-live=polite：加载中/已结束的状态变化对读屏器轻量播报，不打断阅读。
    <div
      ref={sentinelRef}
      data-testid="feed-sentinel"
      className="flex items-center justify-center py-6 text-sm text-gray-400"
      aria-live="polite"
    >
      {loading || hasMore ? (
        // border-t-transparent + animate-spin：单边框缺口旋转的经典 spinner 技法。
        <span className="flex items-center gap-2">
          <span
            className="size-3 animate-spin rounded-full border border-gray-300 border-t-transparent"
            aria-hidden="true"
          />
          加载中...
        </span>
      ) : hasVisibleNotes ? (
        <span className="text-xs tracking-widest text-gray-300">
          —— 没有更多了 ——
        </span>
      ) : null}
    </div>
  );
}
