/**
 * @file moment-plus.tsx
 * @brief Moment Plus 区块：首页 Plus 权益预览与内测申请入口。
 * @description 背景为自包含 CSS 柔光纹理，不引用任何外部图片或视频；动画只在区块接近视口、页面可见且未开启减少动效时运行。
 */
"use client";

// 背景刻意不使用视频或第三方素材：纹理与位移全部由 CSS keyframes 表达，组件只切换
// animation-play-state，因此离屏、标签页隐藏或系统减少动效时完全停机；即使动画不可用，
// 价格卡片与 CTA 也不受影响。

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Sparkles } from "lucide-react";
import {
  useElementInView,
  useReducedMotion,
} from "@/hooks/useViewportActivity";

const BASE_FEATURES = [
  "个性化发现与搜索",
  "收藏、关注与评论",
  "稳定的跨页面浏览上下文",
];

const PLUS_FEATURES = [
  "更细的兴趣与作者控制",
  "创作者数据洞察预览",
  "新能力优先体验名额",
];

export function MomentPlus() {
  const sectionRef = useRef<HTMLElement>(null);
  const reducedMotion = useReducedMotion();
  const nearViewport = useElementInView(sectionRef, "600px 0px");
  const [documentVisible, setDocumentVisible] = useState(true);

  useEffect(() => {
    const syncVisibility = () =>
      setDocumentVisible(document.visibilityState === "visible");
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () =>
      document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  // 三个条件同时成立才允许动画：接近视口、标签页可见、未要求减少动效。
  const animated = nearViewport && documentVisible && !reducedMotion;

  return (
    <section
      id="moment-plus"
      ref={sectionRef}
      data-testid="moment-plus"
      className="relative isolate flex min-h-[720px] w-full scroll-mt-16 items-center overflow-hidden border-t border-[#ece9e2] bg-[#f7f5f1] px-4 py-16 text-[#111827] sm:px-6 md:py-24"
      aria-labelledby="moment-plus-title"
    >
      <div
        className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
        aria-hidden="true"
      >
        <div
          data-testid="moment-plus-backdrop"
          data-animated={animated ? "true" : "false"}
          className="moment-plus-backdrop absolute -inset-[15%]"
          style={{ animationPlayState: animated ? "running" : "paused" }}
        />
        <div className="absolute inset-0 bg-[#f7f5f1]/80" />
      </div>

      <div className="relative z-10 mx-auto w-full max-w-[760px]">
        <div className="text-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-primary-100 bg-white px-3 py-1.5 text-xs font-medium text-primary shadow-sm">
            <Sparkles className="size-3.5 text-accent" aria-hidden="true" />{" "}
            Moment Plus · 内测预览
          </span>
          <h2
            id="moment-plus-title"
            className="mt-5 text-3xl font-semibold leading-tight text-[#111827] sm:text-4xl"
          >
            给持续创作的人，多一点掌控感
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-6 text-[#6b7280] sm:text-base">
            基础体验始终可用。Plus
            面向希望更细地管理兴趣、内容与创作反馈的人，当前采用邀请制开放。
          </p>
        </div>

        <div className="mt-10 grid grid-cols-1 gap-3 text-left md:grid-cols-2 md:gap-5">
          <article className="flex min-h-[320px] flex-col rounded-lg border border-[#e5e7eb] bg-white/90 p-6 shadow-sm backdrop-blur-[10px] sm:p-7">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-[#6b7280]">基础版</span>
              <span className="text-xs text-[#9ca3af]">长期免费</span>
            </div>
            <p className="mt-5 text-4xl font-semibold text-[#111827]">¥0</p>
            <p className="mt-7 text-sm font-medium text-[#374151]">包含</p>
            <ul className="mt-4 space-y-3">
              {BASE_FEATURES.map((feature) => (
                <li
                  key={feature}
                  className="flex items-start gap-2.5 text-sm leading-5 text-[#6b7280]"
                >
                  <Check
                    className="mt-0.5 size-4 shrink-0 text-primary"
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />{" "}
                  {feature}
                </li>
              ))}
            </ul>
            <Link
              href="/search"
              className="mt-auto inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[#dbe0e8] bg-white px-5 text-sm font-semibold text-[#374151] transition-colors hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              继续探索 <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </article>

          <article className="flex min-h-[320px] flex-col rounded-lg border border-primary-200 bg-[#eef2ff]/90 p-6 shadow-[0_20px_60px_rgba(79,70,229,0.12)] backdrop-blur-[10px] sm:p-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="rounded bg-primary px-2 py-1 text-[11px] font-semibold text-white">
                PLUS
              </span>
              <span className="rounded-full border border-primary-200 bg-white/70 px-3 py-1 text-xs text-primary">
                14 天体验名额
              </span>
            </div>
            <div className="mt-5 flex items-baseline gap-2">
              <p className="text-4xl font-semibold text-[#111827]">¥25</p>
              <span className="text-sm text-[#6b7280]">/ 月 · 拟定</span>
            </div>
            <p className="mt-7 text-sm font-medium text-[#374151]">
              基础版全部能力，以及
            </p>
            <ul className="mt-4 space-y-3">
              {PLUS_FEATURES.map((feature) => (
                <li
                  key={feature}
                  className="flex items-start gap-2.5 text-sm leading-5 text-[#6b7280]"
                >
                  <Check
                    className="mt-0.5 size-4 shrink-0 text-accent"
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />{" "}
                  {feature}
                </li>
              ))}
            </ul>
            <Link
              href="/login?mode=register"
              className="mt-auto inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-sm font-semibold text-white transition hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-[#eef2ff]"
            >
              申请内测 <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </article>
        </div>

        <p className="mt-5 text-center text-xs leading-5 text-[#9ca3af]">
          Plus 仍处于邀请制预览阶段，正式价格与权益以开放时为准。
        </p>
      </div>
    </section>
  );
}
