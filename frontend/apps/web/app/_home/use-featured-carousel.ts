/**
 * @file use-featured-carousel.ts
 * @brief 精选轮播 hook：自动播放、手势切换与暂停策略。
 * @description 定时器在悬停/不可见时暂停；组件卸载清理定时器防泄漏。
 */
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { MockNotePreview } from "@/lib/mock-notes";
import {
  AUTO_PLAY_MS,
  getFeaturedSlots,
  wrapIndex,
  type FeaturedSlot,
} from "./featured-model";

/**
 * 精选轮播唯一状态源 hook（useFeaturedCarousel）。
 *
 * 页面角色：featured-recommendations 的控制中枢，向视图层输出派生槽位与操作句柄。
 *
 * 上游：MockNotePreview[]（lib/mock-notes 静态数据）+ featured-model 的
 * AUTO_PLAY_MS / wrapIndex / getFeaturedSlots。
 * 下游：FeaturedRecommendations 及其子组件消费 controller 渲染五槽位轨道与按钮。
 *
 * 关键设计决策：
 * - activeIndex 是唯一真值，visibleSlots 等全部派生，杜绝双源不一致；
 * - 自动播放条件收敛为单个 autoPlaying 布尔（暂停/hover/focus/页面隐藏/减少动效），
 *   任一条件变化即拆除当前 timer 并由 effect 重建，天然避免多重定时器叠加。
 *
 * 特殊约束：notes.length<2 时自动播放短路；索引一律经 wrapIndex 环绕，禁止越界。
 */

/**
 * 轮播对外暴露的只读状态与操作句柄集合。
 */
export interface FeaturedCarouselController {
  /** 当前中心槽位的笔记；由 activeIndex 派生。 */
  activeNote: MockNotePreview;
  /** 自动播放是否实际生效（五个暂停条件全通过才为 true）。 */
  autoPlaying: boolean;
  /** 候选笔记总数，供 End 键跳尾等场景使用。 */
  noteCount: number;
  /** 系统是否要求减少动态效果（透传给 UI 禁用播放按钮）。 */
  reducedMotion: boolean;
  /** 用户是否手动暂停；与 hover/focus 暂停相互独立。 */
  userPaused: boolean;
  /** 以 activeIndex 为中心派生的可见槽位数组（含相对偏移）。 */
  visibleSlots: FeaturedSlot[];
  /** 跳转到指定索引；越界值经 wrapIndex 环绕折回。 */
  goTo: (index: number) => void;
  /** 手动暂停自动播放（用户意图，优先级高于 hover/focus 恢复）。 */
  pauseAutoPlay: () => void;
  /** 恢复自动播放；同时清除 focusWithin，避免键盘焦点残留导致恢复失败。 */
  resumeAutoPlay: () => void;
  /** 标记焦点是否位于轮播内部（聚焦期间暂停）。 */
  setFocusWithin: (focused: boolean) => void;
  /** 标记指针是否悬停在轮播上（悬停期间暂停）。 */
  setHovered: (hovered: boolean) => void;
  /** 上一条（索引减一，环形回绕到末尾）。 */
  showPrevious: () => void;
  /** 下一条（索引加一，环形前进到开头）。 */
  showNext: () => void;
}

/**
 * 创建并驱动轮播状态机。
 *
 * @param notes - 候选笔记数组；长度可为 0/1（自动播放与环绕均退化为安全行为）。
 * @returns FeaturedCarouselController；无网络副作用，仅注册 matchMedia 与
 *          visibilitychange 监听（卸载时成对移除）及自动播放 setTimeout。
 */
export function useFeaturedCarousel(
  notes: MockNotePreview[],
): FeaturedCarouselController {
  const [activeIndex, setActiveIndex] = useState(0);
  // userPaused 是用户显式意图；hovered/focusWithin 是临时性暂停，二者分开建模。
  const [userPaused, setUserPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const reducedMotion = useReducedMotion();
  const documentVisible = useDocumentVisible();
  // 五条件全 AND 才播放：悬停/聚焦暂停是 WCAG“可暂停的移动内容”要求；
  // 页面隐藏与系统减动效同样必须停，避免后台耗电与无障碍冒犯。
  const autoPlaying =
    !userPaused &&
    !hovered &&
    !focusWithin &&
    documentVisible &&
    !reducedMotion;

  // 函数式 setState 基于最新值推进，避免闭包捕获过期的 activeIndex。
  const goTo = useCallback(
    (index: number) => {
      setActiveIndex(wrapIndex(index, notes.length));
    },
    [notes.length],
  );
  const showPrevious = useCallback(() => {
    setActiveIndex((current) => wrapIndex(current - 1, notes.length));
  }, [notes.length]);
  const showNext = useCallback(() => {
    setActiveIndex((current) => wrapIndex(current + 1, notes.length));
  }, [notes.length]);

  useEffect(() => {
    // 单张/空数据无需轮换；返回 undefined 保持 cleanup 类型一致。
    if (!autoPlaying || notes.length < 2) return undefined;
    const timer = window.setTimeout(showNext, AUTO_PLAY_MS);
    // cleanup 清除 timer：依赖（activeIndex/autoPlaying）任一变化都会重置计时，
    // 实现“手动切换后重新计满整个间隔”，且卸载后绝不触发。
    return () => window.clearTimeout(timer);
  }, [activeIndex, autoPlaying, notes.length, showNext]);

  // 槽位几何只随 activeIndex/notes 变化，useMemo 避免每次渲染重算。
  const visibleSlots = useMemo(
    () => getFeaturedSlots(activeIndex, notes),
    [activeIndex, notes],
  );

  return {
    activeNote: notes[activeIndex],
    autoPlaying,
    noteCount: notes.length,
    reducedMotion,
    userPaused,
    visibleSlots,
    goTo,
    pauseAutoPlay: () => setUserPaused(true),
    resumeAutoPlay: () => {
      // 恢复播放必须连带清 focusWithin：若焦点仍标记在轮播内，
      // autoPlaying 的 AND 条件会立刻再次否决恢复。
      setUserPaused(false);
      setFocusWithin(false);
    },
    setFocusWithin,
    setHovered,
    showNext,
    showPrevious,
  };
}

/**
 * 订阅 prefers-reduced-motion 媒体查询。
 * 初值 false（SSR 安全），挂载后先同步一次真实偏好再监听 change；
 * 监听器在 cleanup 中移除，防止卸载/热更新后泄漏。
 */
function useReducedMotion(): boolean {
  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncPreference = () => setReducedMotion(media.matches);
    // 先同步再订阅：否则首帧只能拿到初值 false，直到系统设置变化才被纠正。
    syncPreference();
    media.addEventListener("change", syncPreference);
    return () => media.removeEventListener("change", syncPreference);
  }, []);
  return reducedMotion;
}

/**
 * 跟踪 document.visibilityState：标签页切到后台时返回 false 以暂停自动播放。
 * 同样遵循“先同步初值、再订阅 change、卸载移除监听”的生命周期配对。
 */
function useDocumentVisible(): boolean {
  const [documentVisible, setDocumentVisible] = useState(true);
  useEffect(() => {
    const syncVisibility = () =>
      setDocumentVisible(document.visibilityState === "visible");
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () =>
      document.removeEventListener("visibilitychange", syncVisibility);
  }, []);
  return documentVisible;
}
