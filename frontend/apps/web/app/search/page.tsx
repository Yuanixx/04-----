/**
 * @file page.tsx
 * @brief 搜索页入口：查询参数解析与结果编排。
 * @description 从 URL 同步关键词驱动 use-search-page；支持直接以链接携带关键词进入。
 */
"use client";

// Suspense 边界：useSearchParams 在静态预渲染期间会挂起，必须由它兜底。
import { Suspense } from "react";
import { SearchPageView } from "./search-page-view";
import { useSearchPage } from "./use-search-page";

/** 内层组件：真正消费 URL query 并编排搜索状态。 */
function SearchPageContent() {
  const controller = useSearchPage();
  return <SearchPageView controller={controller} />;
}

/**
 * 搜索路由入口；Suspense 是 useSearchParams 静态预渲染的必要边界。
 *
 * 结构：SearchPage（Suspense 壳）→ SearchPageContent（取控制器）
 *   → SearchPageView（纯展示）。
 * fallback 与正文使用相同限宽容器，切换时布局不跳动。
 */
export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-[1564px] px-4 py-12 text-sm text-text-tertiary">
          加载搜索页…
        </div>
      }
    >
      <SearchPageContent />
    </Suspense>
  );
}
