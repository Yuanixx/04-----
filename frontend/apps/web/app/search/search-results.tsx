/**
 * @file search-results.tsx
 * @brief 搜索结果列表组件：命中卡片与空结果态。
 * @description props 为结果视图模型与分页回调；空结果提供热词推荐引导。
 */
/**
 * 搜索结果展示组件集：结果卡片、自适应网格、加载骨架、空态、排序页签。
 * 纯展示层：数据与回调全部由父级注入，不直接访问缓存或路由。
 */
import Link from "next/link";
import { ArrowRight, Heart, Search } from "lucide-react";
import {
  COVER_ASPECT_CLASSES,
  coverAspectClass,
  detailHref,
  DISCOVERY_RESULTS,
  formatLikes,
  hashId,
  HOT_TAGS,
  SORT_TABS,
} from "./search-model";
import type { NoteItem, SearchSort } from "./types";

/**
 * 卡片内容：封面图 + 标题 + 作者/点赞行。
 * 封面缺图时用 picsum 按 id 哈希生成稳定占位图——
 * 同一条目每次渲染得到同一张图，避免刷新后图片跳变。
 */
function NoteCardContent({ item }: { item: NoteItem }) {
  const imageUrl =
    item.imageUrl ||
    `https://picsum.photos/seed/search-${hashId(item.id)}/640/800`;
  return (
    <>
      <div
        className={`discovery-cover relative overflow-hidden bg-gray-100 ${coverAspectClass(item.id)}`}
      >
        <img
          src={imageUrl}
          alt={item.title}
          className="absolute inset-0 size-full object-cover transition-[filter,transform] duration-300 ease-out group-hover:scale-[1.01]"
          width={640}
          height={800}
          // 长列表图片懒加载 + 异步解码，降低首屏与滚动压力。
          loading="lazy"
          decoding="async"
        />
      </div>
      <div className="px-1 pb-1 pt-2">
        {/* line-clamp-2 限两行，超长标题截断保持网格整齐。 */}
        <p className="line-clamp-2 text-sm font-medium leading-snug text-text-primary">
          {item.title}
        </p>
        <div className="mt-2 flex min-w-0 items-center justify-between gap-2 text-xs text-text-tertiary">
          {/* truncate 防长昵称挤压右侧点赞数；点赞数 shrink-0 保证完整显示。 */}
          <span className="min-w-0 truncate">{item.author}</span>
          <span className="flex shrink-0 items-center gap-1 tabular-nums">
            <Heart
              className="size-3.5 text-accent"
              strokeWidth={1.8}
              aria-hidden="true"
            />
            {formatLikes(item.likes)}
          </span>
        </div>
      </div>
    </>
  );
}

/**
 * 单张结果卡：
 * - 能解析出详情链接时整卡为 Link（大点击热区）；
 * - 解析不出（如本地降级数据缺 id 映射）则退化为纯 article 只读卡片。
 */
function NoteCard({
  item,
  query,
  sort,
}: {
  item: NoteItem;
  query: string;
  sort: SearchSort;
}) {
  // href 携带来源 query/sort，详情页可据此返回时还原搜索上下文。
  const href = detailHref(item, query, sort);
  if (!href) {
    return (
      <article className="discovery-card group rounded-xl">
        <NoteCardContent item={item} />
      </article>
    );
  }

  return (
    <Link
      href={href}
      aria-label={`查看笔记：${item.title}`}
      className="discovery-card group rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
    >
      <NoteCardContent item={item} />
    </Link>
  );
}

/**
 * 按结果数量选择稀疏或常规网格，同时保留搜索上下文链接。
 *
 * 网格策略：
 * - 仅 1 条：单列居中限宽，避免一张图被拉伸满屏；
 * - 2~4 条：稀疏布局（auto-fit 自适应列宽），视觉不显空旷；
 * - ≥5 条：常规多列瀑布式网格（sm 3 列 → lg 4 列 → xl 5 列）。
 */
export function ResultsGrid({
  items,
  query,
  sort,
  testId,
}: {
  items: NoteItem[];
  query: string;
  sort: SearchSort;
  testId?: string;
}) {
  const sparseClassName =
    items.length === 1
      ? "mx-auto grid max-w-[260px] grid-cols-1"
      : "grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-[repeat(auto-fit,minmax(200px,260px))] sm:justify-center sm:gap-x-6";
  const gridClassName =
    items.length < 5
      ? sparseClassName
      : "grid grid-cols-2 gap-x-3 gap-y-7 sm:grid-cols-3 sm:gap-x-5 lg:grid-cols-4 xl:grid-cols-5";

  return (
    // items-start 让各卡片顶部对齐而非拉伸等高，保留封面高度差异的自然感。
    <div className={`${gridClassName} items-start`} data-testid={testId}>
      {/* key 用条目 id：结果有稳定唯一标识，删除/重排时可复用 DOM。 */}
      {items.map((item) => (
        <NoteCard key={item.id} item={item} query={query} sort={sort} />
      ))}
    </div>
  );
}

/** 搜索请求期间保持结果网格尺寸稳定的骨架。 */
export function LoadingSkeleton() {
  return (
    <div
      className="grid grid-cols-2 gap-x-3 gap-y-7 sm:grid-cols-3 sm:gap-x-5 lg:grid-cols-4 xl:grid-cols-5"
      aria-label="正在加载搜索结果"
    >
      {/* 固定 10 个占位卡覆盖首屏；封面高度按真实网格的宽高比序列轮转。 */}
      {Array.from({ length: 10 }).map((_, index) => (
        <div
          key={index}
          className="discovery-card animate-pulse"
          aria-hidden="true"
        >
          <div
            className={`discovery-cover w-full bg-gray-100 ${COVER_ASPECT_CLASSES[index % COVER_ASPECT_CLASSES.length]}`}
          />
          <div className="space-y-2 px-1 pt-2.5">
            {/* 两行灰条模拟标题占位：宽条 + 半宽条，接近真实文本轮廓。 */}
            <div className="h-3 w-11/12 rounded-full bg-gray-100" />
            <div className="h-3 w-1/2 rounded-full bg-gray-100" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 空态下方的推荐区块：从发现数据取前 8 条只读推荐，
 * 延续"换个方向看看"的探索动线，减少死胡同体验。
 */
function EmptyRecommendations({
  query,
  sort,
}: {
  query: string;
  sort: SearchSort;
}) {
  return (
    <section
      className="border-t border-border pt-8"
      aria-labelledby="empty-recommendations-title"
    >
      <div className="mb-5 flex items-end justify-between gap-4">
        <div>
          <p className="mb-1 text-xs font-semibold uppercase tracking-[0.18em] text-primary">
            Keep exploring
          </p>
          <h2
            id="empty-recommendations-title"
            className="text-xl font-semibold text-text-primary"
          >
            换个方向看看
          </h2>
        </div>
        <Link
          href="/search"
          className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:text-primary-dark"
        >
          返回发现 <ArrowRight className="size-4" aria-hidden="true" />
        </Link>
      </div>
      <ResultsGrid
        items={DISCOVERY_RESULTS.slice(0, 8)}
        query={query}
        sort={sort}
        testId="search-empty-recommendations"
      />
    </section>
  );
}

/** 搜索无结果时给出可操作的热门词和只读推荐。 */
export function EmptyState({
  query,
  sort,
  onTagClick,
}: {
  query: string;
  sort: SearchSort;
  onTagClick: (tag: string) => void;
}) {
  return (
    <div className="pb-8">
      {/* 上半部：图标 + 文案 + 热门标签快捷入口。 */}
      <div className="mx-auto flex max-w-md flex-col items-center justify-center px-6 py-14 text-center">
        <div className="mb-4 flex size-14 items-center justify-center rounded-full bg-primary-50 text-primary">
          <Search className="size-6" strokeWidth={1.7} aria-hidden="true" />
        </div>
        <p className="text-base font-medium text-text-primary">
          没有找到相关结果
        </p>
        <p className="mt-1.5 text-sm text-text-tertiary">
          试试其他关键词或热门标签
        </p>
        <div className="mt-5 flex max-w-sm flex-wrap justify-center gap-2">
          {/* 点击热词等价于用该词重新搜索（导航到 /search?q=热词）。 */}
          {HOT_TAGS.slice(0, 5).map(({ label }) => (
            <button
              key={label}
              type="button"
              onClick={() => onTagClick(label)}
              className="rounded-full bg-primary-50 px-3 py-1.5 text-sm font-medium text-primary transition-colors hover:bg-primary-100"
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <EmptyRecommendations query={query} sort={sort} />
    </div>
  );
}

/**
 * 排序页签：role=tablist/tab + aria-selected 表达选中态。
 * 切换只改客户端排序（见 use-search-page 的 handleSortChange），不发新请求。
 */
export function SortTabs({
  value,
  onChange,
}: {
  value: SearchSort;
  onChange: (sort: SearchSort) => void;
}) {
  return (
    <div
      className="flex items-center gap-1"
      role="tablist"
      aria-label="搜索结果排序"
    >
      {SORT_TABS.map((tab) => {
        const active = value === tab.key;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.key)}
            className={`rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${active ? "bg-primary-50 text-primary" : "text-text-secondary hover:bg-gray-100 hover:text-text-primary"}`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
