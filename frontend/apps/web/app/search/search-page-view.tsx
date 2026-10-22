/**
 * @file search-page-view.tsx
 * @brief 搜索页视图编排组件：发现页与结果页两态切换。
 * @description 有关键词渲染结果列表否则渲染发现页；加载中显示骨架避免布局跳动。
 */
/**
 * 搜索页视图层：按控制器状态分支渲染降级提示 / 发现页 / 结果区。
 * 本文件不持有状态，所有判断依据均来自 SearchPageController。
 */
import { SearchDiscovery } from "./search-discovery";
import {
  EmptyState,
  LoadingSkeleton,
  ResultsGrid,
  SortTabs,
} from "./search-results";
import type { SearchPageController } from "./use-search-page";

/**
 * 降级提示条：后端不可用、结果来自本地数据时展示。
 * 两个前置条件缺一不可——快照必须对应当前 query，
 * 否则切换关键词后旧降级提示会残留。
 */
function DegradedNotice({ controller }: { controller: SearchPageController }) {
  if (!controller.snapshotIsCurrent || !controller.snapshot.degraded)
    return null;
  return (
    <div
      className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
      role="status"
    >
      搜索服务暂时不可用，当前展示本地结果
      {/* retry 即 doSearch：强制绕过缓存重新请求后端。 */}
      <button
        type="button"
        onClick={() => void controller.retry(controller.query)}
        className="ml-2 font-semibold underline underline-offset-2"
      >
        重试后端搜索
      </button>
    </div>
  );
}

/**
 * 就绪结果区：仅在 ready 时渲染。
 * 内部再分两支——有结果显示计数 + 排序页签 + 网格；无结果显示空态引导。
 */
function ReadyResults({ controller }: { controller: SearchPageController }) {
  if (!controller.ready) return null;
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-text-tertiary">
          搜索&ldquo;{controller.query}&rdquo;，共{" "}
          <span className="font-medium text-text-primary">
            {controller.snapshot.total}
          </span>{" "}
          个结果
        </p>
        {/* 空结果时排序无意义，隐藏 SortTabs 减少无效交互。 */}
        {controller.results.length > 0 && (
          <SortTabs
            value={controller.sort}
            onChange={controller.handleSortChange}
          />
        )}
      </div>
      {/* 三元分支：空态给可操作引导（热词/推荐），非空走结果网格。 */}
      {controller.results.length === 0 ? (
        <EmptyState
          query={controller.query}
          sort={controller.sort}
          onTagClick={controller.handleTagClick}
        />
      ) : (
        <ResultsGrid
          items={controller.sortedResults}
          query={controller.query}
          sort={controller.sort}
          testId="search-results-grid"
        />
      )}
    </>
  );
}

/** 有关键词时的结果容器：loading 骨架与就绪结果互斥出现。 */
function QueryResults({ controller }: { controller: SearchPageController }) {
  if (!controller.hasQuery) return null;
  return (
    <section>
      {controller.loading && <LoadingSkeleton />}
      <ReadyResults controller={controller} />
    </section>
  );
}

/** 保持搜索页既有 DOM 层级，只把状态编排交给控制器。 */
export function SearchPageView({
  controller,
}: {
  controller: SearchPageController;
}) {
  return (
    // 与 Suspense fallback 相同的限宽容器，保证首屏切换不跳动。
    <div className="mx-auto max-w-[1564px] px-3 py-4 sm:px-5 sm:py-6 lg:px-6 xl:px-8">
      <DegradedNotice controller={controller} />
      {/* 无关键词时展示发现内容（热门标签/推荐），有关键词则完全让位给结果区。 */}
      {!controller.hasQuery && (
        <SearchDiscovery onTagClick={controller.handleTagClick} />
      )}
      <QueryResults controller={controller} />
    </div>
  );
}
