/**
 * @file search-discovery.tsx
 * @brief 搜索发现组件：热词榜与历史记录。
 * @description 热词来自聚合接口、历史来自本地存储；点击即触发搜索并写入历史。
 */
import { Compass, Sparkles, TrendingUp } from "lucide-react";
import { DISCOVERY_RESULTS, HOT_TAGS } from "./search-model";
import { ResultsGrid } from "./search-results";

function DiscoveryHeader() {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <div className="mb-2 inline-flex items-center gap-2 text-xs font-semibold text-primary">
          <Compass className="size-4" strokeWidth={1.8} aria-hidden="true" />
          发现
        </div>
        <h1
          id="search-discovery-title"
          className="text-2xl font-semibold leading-tight text-text-primary sm:text-3xl"
        >
          探索此刻
        </h1>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          搜索笔记、作者或标签，找到下一件想看的事。
        </p>
      </div>
      <span className="inline-flex items-center gap-2 text-xs text-text-tertiary">
        <TrendingUp className="size-4 text-accent" aria-hidden="true" />
        内容持续更新
      </span>
    </div>
  );
}

function HotSearches({ onTagClick }: { onTagClick: (tag: string) => void }) {
  return (
    <div className="mt-6">
      <h2 className="mb-3 text-sm font-semibold text-text-primary">热门搜索</h2>
      <div className="flex flex-wrap gap-2">
        {HOT_TAGS.map(({ label, emoji }) => (
          <button
            type="button"
            key={label}
            onClick={() => onTagClick(label)}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border bg-white px-3 text-sm text-text-secondary transition-colors hover:border-primary-200 hover:bg-primary-50 hover:text-primary"
          >
            <span className="text-sm leading-none" aria-hidden="true">
              {emoji}
            </span>
            <span className="font-medium">{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function TrendingResults() {
  return (
    <section className="pt-7" aria-labelledby="search-trending-title">
      <div className="mb-5 flex items-end justify-between gap-4">
        <div>
          <p className="mb-1 inline-flex items-center gap-1.5 text-xs font-semibold text-accent">
            <Sparkles className="size-3.5" aria-hidden="true" /> 推荐浏览
          </p>
          <h2
            id="search-trending-title"
            className="text-xl font-semibold text-text-primary"
          >
            正在发生
          </h2>
        </div>
        <p className="hidden text-sm text-text-tertiary sm:block">
          先浏览，再用关键词缩小范围
        </p>
      </div>
      <ResultsGrid
        items={DISCOVERY_RESULTS}
        query=""
        sort="relevance"
        testId="search-discovery-grid"
      />
    </section>
  );
}

/** 裸搜索路由的发现内容；标签点击只负责推进 URL 查询。 */
export function SearchDiscovery({
  onTagClick,
}: {
  onTagClick: (tag: string) => void;
}) {
  return (
    <div className="pb-8">
      <section
        className="border-b border-border pb-6"
        aria-labelledby="search-discovery-title"
      >
        <DiscoveryHeader />
        <HotSearches onTagClick={onTagClick} />
      </section>
      <TrendingResults />
    </div>
  );
}
