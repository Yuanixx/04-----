/**
 * @file recommendation-capabilities.tsx
 * @brief 推荐能力说明区块：算法特性展示卡。
 * @description 静态展示七路召回/排序/重排能力；仅营销呈现不参与数据链路。
 */
"use client";

// 推荐能力叙事组件使用一个 active index 驱动标签、图标和说明；自动轮换只在
// 接近视口后启动，用户手动选择会接管控制。reduced-motion 用户不承受非必要动画。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Compass,
  Gauge,
  Heart,
  RefreshCw,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import {
  useElementInView,
  useReducedMotion,
} from "@/hooks/useViewportActivity";

/** 单个推荐能力页签的内容和视觉令牌。 */
interface Capability {
  key: string;
  label: string;
  title: string;
  description: string;
  icon: LucideIcon;
  accent: string;
  soft: string;
  points: { title: string; detail: string; width: string }[];
}

const CAPABILITIES: Capability[] = [
  {
    key: "recall",
    label: "更懂兴趣",
    title: "把你真正关心的内容放在前面",
    description:
      "浏览、停留、关注和主动搜索共同塑造内容顺序，同时保留你尚未遇见的新方向。",
    icon: Heart,
    accent: "#4f46e5",
    soft: "#eef2ff",
    points: [
      { title: "最近喜欢的主题", detail: "跟随当下兴趣变化", width: "88%" },
      { title: "关注作者的新内容", detail: "不漏掉熟悉的创作者", width: "72%" },
      { title: "适量的新鲜探索", detail: "避免内容越看越窄", width: "54%" },
    ],
  },
  {
    key: "ranking",
    label: "响应更快",
    title: "每次打开，都尽快回到想看的节奏",
    description:
      "页面优先呈现可用内容，个性化服务暂时不可用时也会平稳切换到热门发现。",
    icon: Gauge,
    accent: "#0f766e",
    soft: "#ecfdf5",
    points: [
      { title: "首屏优先", detail: "先看到内容，再继续补充", width: "90%" },
      { title: "上下文保留", detail: "返回时保留搜索和排序", width: "76%" },
      { title: "稳定降级", detail: "服务波动不让页面空白", width: "64%" },
    ],
  },
  {
    key: "rerank",
    label: "保持新鲜",
    title: "相关，但不会只剩一种答案",
    description:
      "相似内容之间穿插不同作者、主题和新内容，让连续浏览仍然有变化。",
    icon: Compass,
    accent: "#db2777",
    soft: "#fdf2f8",
    points: [
      { title: "作者更分散", detail: "减少同一来源连续出现", width: "82%" },
      { title: "主题有变化", detail: "保留相邻兴趣的探索", width: "69%" },
      { title: "新内容有机会", detail: "给刚发布的内容留位置", width: "58%" },
    ],
  },
  {
    key: "feedback",
    label: "反馈可控",
    title: "你的选择会改变接下来看到什么",
    description:
      "点赞、收藏、关注和跳过都会用于调整后续内容，设置和状态保持清晰可见。",
    icon: RefreshCw,
    accent: "#b45309",
    soft: "#fffbeb",
    points: [
      { title: "明确喜欢", detail: "点赞与收藏强化方向", width: "84%" },
      { title: "持续关注", detail: "作者关系影响后续发现", width: "70%" },
      { title: "自然跳过", detail: "减少不相关内容出现", width: "52%" },
    ],
  },
];

export function RecommendationCapabilities() {
  const sectionRef = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
  const [hasInteracted, setHasInteracted] = useState(false);
  const reducedMotion = useReducedMotion();
  const inView = useElementInView(sectionRef, "0px", 0.3);
  const capability = CAPABILITIES[active];

  useEffect(() => {
    // 离屏时不创建定时器，降低长首页的后台 CPU；cleanup 防止卸载后推进 index。
    if (!inView || reducedMotion || hasInteracted) return;
    const timer = window.setInterval(
      () => setActive((current) => (current + 1) % CAPABILITIES.length),
      5_000,
    );
    return () => window.clearInterval(timer);
  }, [hasInteracted, inView, reducedMotion]);

  const select = useCallback((index: number) => {
    // 手动控制后停止自动轮换，让用户阅读节奏优先于自动动画。
    setHasInteracted(true);
    setActive((index + CAPABILITIES.length) % CAPABILITIES.length);
  }, []);

  const Icon = capability.icon;

  return (
    <section
      id="capabilities"
      ref={sectionRef}
      data-testid="moment-capabilities"
      data-active-capability={capability.key}
      className="w-full scroll-mt-16 border-y border-[#e7e4dd] bg-[#f8f7f4] py-14 text-[#111827] sm:py-16 md:py-24"
      aria-labelledby="capabilities-title"
    >
      <div className="mx-auto max-w-[1180px] px-4 sm:px-6">
        <div className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between md:gap-10">
          <div className="max-w-2xl">
            <span className="inline-flex items-center gap-2 rounded-lg border border-[#e5e7eb] bg-white px-3 py-1.5 text-xs font-medium text-primary">
              <Sparkles className="size-3.5" aria-hidden="true" /> 个性化发现
            </span>
            <h2
              id="capabilities-title"
              className="mt-5 text-3xl font-semibold leading-tight sm:text-4xl"
            >
              更顺手的发现体验
            </h2>
          </div>
          <p className="max-w-md text-sm leading-7 text-[#6b7280] sm:text-base">
            复杂处理留在后台，页面只保留清楚、稳定、可以继续浏览的结果。
          </p>
        </div>

        <div
          className="mt-9 grid grid-cols-2 gap-2 sm:grid-cols-4"
          role="tablist"
          aria-label="发现体验"
        >
          {CAPABILITIES.map((item, index) => {
            const selected = active === index;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => select(index)}
                className={`min-h-11 rounded-lg border px-3 text-sm font-medium transition-colors ${selected ? "border-primary-200 bg-primary-50 text-primary" : "border-[#e5e7eb] bg-white text-[#6b7280] hover:text-[#111827]"}`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="mt-5 overflow-hidden rounded-lg border border-[#dedbd4] bg-white shadow-sm">
          <div
            key={capability.key}
            className="grid min-h-[420px] md:grid-cols-[0.9fr_1.1fr]"
          >
            <div className="flex flex-col justify-between border-b border-[#ece9e2] p-6 sm:p-8 md:border-b-0 md:border-r md:p-10">
              <div>
                <span
                  className="flex size-12 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: capability.soft,
                    color: capability.accent,
                  }}
                >
                  <Icon className="size-5" aria-hidden="true" />
                </span>
                <h3 className="mt-6 text-2xl font-semibold leading-tight sm:text-3xl">
                  {capability.title}
                </h3>
                <p className="mt-4 text-sm leading-7 text-[#6b7280] sm:text-base">
                  {capability.description}
                </p>
              </div>
              <p className="mt-8 text-xs text-[#9ca3af]">
                Moment 会随着你的浏览持续调整。
              </p>
            </div>

            <div className="flex flex-col justify-center p-6 sm:p-8 md:p-10">
              <p className="mb-6 text-sm font-semibold text-[#374151]">
                内容顺序会参考
              </p>
              <div className="space-y-7">
                {capability.points.map((point) => (
                  <div key={point.title}>
                    <div className="mb-2 flex items-start justify-between gap-4">
                      <span className="text-sm font-medium text-[#111827]">
                        {point.title}
                      </span>
                      <span className="text-right text-xs leading-5 text-[#9ca3af]">
                        {point.detail}
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-[#f1f2f4]">
                      <div
                        className="h-full rounded-full transition-[width] duration-500 ease-out motion-reduce:transition-none"
                        style={{
                          backgroundColor: capability.accent,
                          width: point.width,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-5 flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={() => select(active - 1)}
            className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-[#e5e7eb] bg-white text-[#4b5563] hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label="上一项发现体验"
            title="上一项发现体验"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </button>
          <p className="min-w-0 text-center text-sm text-[#6b7280]">
            {capability.label}
          </p>
          <button
            type="button"
            onClick={() => select(active + 1)}
            className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-[#e5e7eb] bg-white text-[#4b5563] hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label="下一项发现体验"
            title="下一项发现体验"
          >
            <ArrowRight className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
