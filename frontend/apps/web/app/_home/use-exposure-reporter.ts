/**
 * @file use-exposure-reporter.ts
 * @brief 可视曝光与客户端行为上报 hook：IntersectionObserver + 批量队列 + 幂等 eventId。
 * @description 只有卡片真正进入可视区并停留超过阈值才上报曝光；点击/停留/分享三类
 * 行为事实走独立接口，同样由 eventId 幂等。曝光队列先于行为队列发送，保证服务端
 * 先有曝光行、后有互动事实，归因不会因批次顺序丢失。匿名浏览与 session 未建立时零请求。
 */
"use client";

import { useEffect, useRef, type RefObject } from "react";
import type { ExposureEventPayload } from "@/services/feed";
import type {
  BehaviorEventPayload,
  ClientBehaviorType,
} from "@/services/behavior";

/** 队列刷新间隔：2s 一批，兼顾实时性与请求数。 */
const FLUSH_INTERVAL_MS = 2_000;

/** 单批上限，与后端批量上限留出余量。 */
const MAX_BATCH = 20;

/** 可见面积占比阈值：卡片至少一半在视口内才算看过。 */
const MIN_VISIBLE_RATIO = 0.5;

/** 停留阈值：高速滚过（不到 500ms）的卡片不算真实曝光，避免灌水。 */
const MIN_VISIBLE_MS = 500;

/** 停留事实下限：不足 1 秒与曝光重复，不单独上报。 */
const MIN_DWELL_MS = 1_000;

/** 停留事实上限（30 分钟），与后端 MAX_CLIENT_DWELL_MS 对齐。 */
const MAX_BEHAVIOR_DWELL_MS = 1_800_000;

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
  const behaviorRef = useRef<BehaviorEventPayload[]>([]);
  const reportedRef = useRef<Set<string>>(new Set());
  const behaviorReportedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    // 三重前置：有会话、有登录态、浏览器支持 IntersectionObserver。
    if (!sessionId || !hasAccessToken()) return undefined;
    const container = containerRef.current;
    if (!container || typeof IntersectionObserver === "undefined") {
      return undefined;
    }
    // const 快照：闭包（observer/timer）里读到的始终是本轮 effect 的会话。
    const activeSession = sessionId;

    // 曝光队列必须先于行为队列发送：先有曝光行，互动才可能被归因。
    // 串行链保证并发 flush（定时器与点击同时触发）不会打乱两次请求的先后。
    let flushChain: Promise<void> = Promise.resolve();
    const flush = (): Promise<void> => {
      const run = async (): Promise<void> => {
        const exposures = pendingRef.current;
        pendingRef.current = [];
        const behaviors = behaviorRef.current;
        behaviorRef.current = [];
        if (exposures.length > 0) {
          try {
            // 动态 import：埋点不进入首页主包，失败也不影响渲染。
            const { feedService } = await import("@/services/feed");
            await feedService.reportExposures(exposures);
          } catch {
            // 埋点失败静默丢弃：已上报集合不回滚，避免一次浏览被反复重发放大请求。
            // 服务端幂等只是兜底，不是重试策略。
          }
        }
        if (behaviors.length > 0) {
          try {
            const { behaviorService } = await import("@/services/behavior");
            await behaviorService.report(behaviors);
          } catch {
            // 同曝光：行为上报失败不回滚已记录集合。
          }
        }
      };
      flushChain = flushChain.then(run, run);
      return flushChain;
    };

    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    // 可视起始时间：曝光成立（停留满阈值或点击）后登记，离开视口时结算停留。
    const visibleSince = new Map<number, number>();

    /** 停留结算：不足下限或已上报过则丢弃；eventId 固定，重发天然幂等。 */
    const reportDwell = (noteId: number): void => {
      const since = visibleSince.get(noteId);
      if (since == null) return;
      visibleSince.delete(noteId);
      const dwellMs = Date.now() - since;
      if (dwellMs < MIN_DWELL_MS) return;
      const eventId = `${activeSession}:${noteId}:dwell`;
      if (behaviorReportedRef.current.has(eventId)) return;
      behaviorReportedRef.current.add(eventId);
      behaviorRef.current.push({
        eventId,
        noteId,
        type: "dwell",
        sessionId: activeSession,
        dwellMs: Math.min(dwellMs, MAX_BEHAVIOR_DWELL_MS),
      });
      if (behaviorRef.current.length >= MAX_BATCH) void flush();
    };

    /** 行为入队；点击与停留共用，eventId 负责会话内去重。 */
    const queueBehavior = (
      noteId: number,
      type: ClientBehaviorType,
    ): void => {
      const eventId = `${activeSession}:${noteId}:${type}`;
      if (behaviorReportedRef.current.has(eventId)) return;
      behaviorReportedRef.current.add(eventId);
      behaviorRef.current.push({
        eventId,
        noteId,
        type,
        sessionId: activeSession,
      });
    };

    /** 停留达标后入队曝光并登记可视起点；eventId 固定为 `session:noteId`。 */
    const commit = (noteId: number, position: number, ratio: number): void => {
      const eventId = `${activeSession}:${noteId}`;
      if (reportedRef.current.has(eventId)) return;
      reportedRef.current.add(eventId);
      visibleSince.set(noteId, Date.now());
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
          } else {
            // 未停留满阈值就离开视口：取消本次曝光；已成立的曝光则结算停留。
            if (pendingTimer != null) {
              clearTimeout(pendingTimer);
              timers.delete(noteId);
            }
            reportDwell(noteId);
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

    // 点击是强证据：即使停留未满 500ms，也先补一条曝光（ratio=1）再上报点击，
    // 否则快速点击的卡片没有曝光行，点击标签永远无法归因。
    const onClick = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const card = target.closest<HTMLElement>(CARD_SELECTOR);
      if (!card || !container.contains(card)) return;
      const noteId = Number(card.dataset.exposureNoteId);
      if (!Number.isFinite(noteId) || noteId <= 0) return;
      const position = Number(card.dataset.exposurePosition ?? "0");
      commit(noteId, position, 1);
      queueBehavior(noteId, "click");
      void flush();
    };
    // 捕获阶段：链接自身的 onClick/导航不会阻止这次事实采集。
    container.addEventListener("click", onClick, true);

    const interval = setInterval(() => void flush(), FLUSH_INTERVAL_MS);
    // 页面隐藏或离开时结算停留并发掉剩余队列，否则最后一屏事实会丢。
    // 只有真正隐藏才结算停留：切回前台不应提前截断仍在视口内的停留时长。
    const flushOnHide = (): void => {
      if (document.visibilityState === "hidden") {
        visibleSince.forEach((_since, noteId) => reportDwell(noteId));
      }
      void flush();
    };
    window.addEventListener("pagehide", flushOnHide);
    document.addEventListener("visibilitychange", flushOnHide);

    return () => {
      observer.disconnect();
      mutations.disconnect();
      clearInterval(interval);
      container.removeEventListener("click", onClick, true);
      window.removeEventListener("pagehide", flushOnHide);
      document.removeEventListener("visibilitychange", flushOnHide);
      // 卸载时结算仍在视口内的停留，避免切换路由丢掉整屏停留事实。
      visibleSince.forEach((_since, noteId) => reportDwell(noteId));
      // forEach 而非 for..of：tsconfig 的 target 低于 es2015，Map 迭代器需要
      // downlevelIteration，直接遍历会让 next build 的类型检查失败。
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
      void flush();
    };
  }, [sessionId, containerRef]);
}
