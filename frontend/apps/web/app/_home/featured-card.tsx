/**
 * @file featured-card.tsx
 * @brief 精选卡片组件：首页头部的运营位大卡。
 * @description props 为精选笔记与轮播控制回调；图片加载失败降级渐变背景。
 */
import Image from "next/image";
import type { MockNotePreview } from "@/lib/mock-notes";

/**
 * 精选轮播的单张卡片视图（FeaturedCard）。
 *
 * 页面角色：featured-recommendations 五槽位轮播的最小展示单元，纯展示组件。
 *
 * 上游：MockNotePreview 数据与 renderMedia/isActive 均由轮播层
 * （use-featured-carousel + featured-model 槽位派生）计算后传入。
 * 下游：无子级消费方；图片经 next/image 直接输出 DOM。
 *
 * 关键设计决策：只有中心候选（isActive）声明 eager + fetchPriority=high，
 * 邻槽保持 lazy——把带宽集中给当前主图，切换瞬间不与预加载互相争抢。
 *
 * 特殊约束：renderMedia=false 时完全不挂载 <Image> 节点（仅保留文字区），
 * 用于远端槽位抑制不可见图片的网络开销。
 */

/**
 * sizes 提示串：三档断点与槽位实际渲染宽度一一对应——
 * xl(≥1280px) 槽宽 290px、sm(≥640px) 槽宽 260px、更小视口取 min(58vw, 226px)。
 * 浏览器据此从 srcset 挑选最接近布局宽度的候选，避免下载过大图。
 */
const FEATURED_IMAGE_SIZES =
  "(min-width: 1280px) 290px, (min-width: 640px) 260px, min(58vw, 226px)";

/**
 * 将点赞数压缩为社区惯用短格式。
 *
 * @param likes - 原始点赞数，非负整数。
 * @returns ≥10000 显示 x.xw（“万”的拼音缩写），≥1000 显示 x.xk，
 *          其余原样十进制字符串；一位小数在信息密度与精度间取平衡。
 */
function formatLikes(likes: number): string {
  // 阈值 1 万/1 千对齐中文社区计数习惯（万 > k > 原值），避免长数字撑破卡片。
  if (likes >= 10_000) return `${(likes / 10_000).toFixed(1)}w`;
  if (likes >= 1_000) return `${(likes / 1_000).toFixed(1)}k`;
  return String(likes);
}

/**
 * 渲染单张精选卡：4:5 封面 + 分类角标 + 两行标题 + 作者/点赞行。
 *
 * @param note - 展示数据；id 同时用作 Picsum 图片 seed，保证同一笔记封面稳定可复现。
 * @param isActive - 是否为中心主推槽位；决定 alt 文案、eager 加载与高抓取优先级。
 * @param renderMedia - false 时不挂载图片节点（远端邻槽省流量），文字区照常渲染。
 * @returns 无内部状态、无副作用的 article 元素。
 */
export function FeaturedCard({
  note,
  isActive,
  renderMedia,
}: {
  note: MockNotePreview;
  isActive: boolean;
  renderMedia: boolean;
}) {
  return (
    <article className="overflow-hidden rounded-xl bg-white shadow-[0_12px_36px_rgba(17,24,39,0.10)] ring-1 ring-black/[0.04]">
      {/* aspect-[4/5] 与下方 576x720 请求尺寸同比，裁切不变形且高度可预占。 */}
      <div className="relative aspect-[4/5] overflow-hidden bg-gray-100">
        {renderMedia && (
          // seed=featured-{id}：同一笔记每次轮播回来都是同一张图，保持视觉记忆连续。
          // unoptimized：Picsum 已是 CDN 图，跳过 next/image 优化器二次代理。
          <Image
            src={`https://picsum.photos/seed/featured-${note.id}/576/720`}
            sizes={FEATURED_IMAGE_SIZES}
            alt={isActive ? note.title : ""}
            className="size-full object-cover"
            draggable={false}
            width={576}
            height={720}
            unoptimized
            loading={isActive ? "eager" : "lazy"}
            fetchPriority={isActive ? "high" : undefined}
          />
        )}
        <span className="absolute left-3 top-3 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-primary shadow-sm backdrop-blur-sm">
          {note.category}
        </span>
        {/* 纯装饰性压暗渐变；pointer-events-none 避免拦截槽位点击。 */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/20 to-transparent" />
      </div>
      <div className="space-y-3 p-3.5 sm:p-4">
        {/* min-h 固定为两行行高：标题只有一行时卡片高度不变，轮播切换不跳动。 */}
        <h3 className="line-clamp-2 min-h-[2.5rem] text-sm font-semibold leading-5 text-text-primary sm:text-[15px]">
          {note.title}
        </h3>
        <div className="flex items-center justify-between gap-3 text-xs text-text-secondary">
          <span className="min-w-0 truncate">{note.author}</span>
          <span className="flex shrink-0 items-center gap-1 tabular-nums">
            <span className="text-accent" aria-hidden="true">
              ♥
            </span>
            {formatLikes(note.likes)}
          </span>
        </div>
      </div>
    </article>
  );
}
