/**
 * @file use-exposure-reporter.ts
 * @brief 可视曝光上报 hook：IntersectionObserver + 批量队列 + 幂等 eventId。
 * @description 只有卡片真正进入可视区并停留超过阈值才上报，服务端按 (user, eventId)
 * 幂等落库。匿名浏览、降级预览与 session 未建立时不产生任何请求。
 */
"use client";

import { useEffect, useRef, type RefObject } from "react";
import type { ExposureEventPayload } from "@/services/feed";

/** 队列刷新间隔：2s 一批，兼顾实时性与请求数。 */
const FLUSH_INTERVAL_MS = 2_000;

/** 单批上限，与后端 MAX_EXPOSURE_BATCH=50 留出余量。 */
const MAX_BATCH = 20;

/** 可见面积占比阈值：卡片至少一半在视口内才算看过。 */
const MIN_VISIBLE_RATIO = 0.5;

/** 停留阈值：高速滚过（不到 500ms）的卡片不算真实曝光，避免灌水。 */
const MIN_VISIBLE_MS = 500;

/** 只有带曝光标记的卡片才参与观测（静态预览卡没有该属性）。 */
const CARD_SELECTOR = "[data-exposure-note-id]";

/** 匿名浏览没有稳定身份可归因，服务端也会拒收；这里直接不发请求。 */
function hasAccessToken(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.localStorage.getItem("token"));
}

/**
 * 观测信息流网格，把真实可视曝光批量上报给后端。
 *
 * @param sessionId - 当前推荐会话 ID；为空（预览/降级态）时不上报
 * @param containerRef - 瀑布流容器（含 data-exposure-note-id 的卡片后代）
 * @sideeffect 注册 IntersectionObserver / MutationObserver / 定时器与页面隐藏监听，
 *             effect 清理时一并释放并把剩余队列发出去。
 */
export function useExposureReporter(
  sessionId: string | null | undefined,
  containerRef: RefObject<HTMLElement | null>,
): void {
  // 队列与已上报集合跨 session 复用；eventId 自带 session 前缀，不会互相污染。
  const pendingRef = useRef<ExposureEventPayload[]>([]);
  const reportedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    // 三重前置：有会话、有登录态、浏览器支持 IntersectionObserver。
    if (!sessionId || !hasAccessToken()) return undefined;
    const container = containerRef.current;
    if (!container || typeof IntersectionObserver === "undefined") {
      return undefined;
    }
    // const 快照：闭包（observer/timer）里读到的始终是本轮 effect 的会话。
    const activeSession = sessionId;

    const flush = async (): Promise<void> => {
      if (pendingRef.current.length === 0) return;
      const events = pendingRef.current;
      pendingRef.current = [];
      try {
        // 动态 import：曝光上报不进入首页主包，失败也不影响渲染。
        const { feedService } = await import("@/services/feed");
        await feedService.reportExposures(events);
      } catch {
        // 埋点失败静默丢弃：已上报集合不回滚，避免一次浏览被反复重发放大请求。
        // 服务端幂等只是兜底，不是重试策略。
      }
    };

    const timers = new Map<number, ReturnType<typeof setTimeout>>();

    /** 停留达标后入队；eventId 固定为 `session:noteId`，重发天然幂等。 */
    const commit = (noteId: number, position: number, ratio: number): void => {
      const eventId = `${activeSession}:${noteId}`;
      if (reportedRef.current.has(eventId)) return;
      reportedRef.current.add(eventId);
      pendingRef.current.push({
        eventId,
        noteId,
        sessionId: activeSession,
        position: Number.isFinite(position) ? position : 0,
        visibleRatio: Math.round(Math.min(Math.max(ratio, 0), 1) * 1000) / 1000,
      });
      if (pendingRef.current.length >= MAX_BATCH) void flush();
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const element = entry.target as HTMLElement;
          const noteId = Number(element.dataset.exposureNoteId);
          if (!Number.isFinite(noteId) || noteId <= 0) continue;
          const position = Number(element.dataset.exposurePosition ?? "0");
          const pendingTimer = timers.get(noteId);
          if (
            entry.isIntersecting &&
            entry.intersectionRatio >= MIN_VISIBLE_RATIO
          ) {
            if (pendingTimer != null) continue;
            timers.set(
              noteId,
              setTimeout(() => {
                timers.delete(noteId);
                commit(noteId, position, entry.intersectionRatio);
              }, MIN_VISIBLE_MS),
            );
          } else if (pendingTimer != null) {
            // 未停留满阈值就离开视口：取消本次曝光。
            clearTimeout(pendingTimer);
            timers.delete(noteId);
          }
        }
      },
      { threshold: [MIN_VISIBLE_RATIO] },
    );

    // 新卡片随时可能出现（翻页、切分类）：已观测过的打标记跳过，不重复 observe。
    const observeNewCards = (): void => {
      container.querySelectorAll<HTMLElement>(CARD_SELECTOR).forEach((element) => {
        if (element.dataset.exposureObserved === "1") return;
        element.dataset.exposureObserved = "1";
        observer.observe(element);
      });
    };
    observeNewCards();
    const mutations = new MutationObserver(observeNewCards);
    mutations.observe(container, { childList: true, subtree: true });

    const interval = setInterval(() => void flush(), FLUSH_INTERVAL_MS);
    // 页面隐藏或离开时发掉剩余队列，否则最后一屏曝光会丢。
    const flushOnHide = (): void => void flush();
    window.addEventListener("pagehide", flushOnHide);
    document.addEventListener("visibilitychange", flushOnHide);

    return () => {
      observer.disconnect();
      mutations.disconnect();
      clearInterval(interval);
      window.removeEventListener("pagehide", flushOnHide);
      document.removeEventListener("visibilitychange", flushOnHide);
      // forEach 而非 for..of：tsconfig 的 target 低于 es2015，Map 迭代器需要
      // downlevelIteration，直接遍历会让 next build 的类型检查失败。
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
      void flush();
    };
  }, [sessionId, containerRef]);
}
