/**
 * @file useViewportActivity.ts
 * @brief 视口活动 hook：元素进入视口的观察与回调。
 * @description 基于 IntersectionObserver 封装一次性/持续可见回调；用于懒加载与触底加载，卸载时断开观察防泄漏。
 */
"use client";

import { useEffect, useState, type RefObject } from "react";

/**
 * 视口活动相关基础 hooks（useViewportActivity）。
 *
 * 页面角色：跨页面复用的通用交互层，提供减少动效订阅与元素入视口检测两个能力。
 *
 * 上游：window.matchMedia 与 IntersectionObserver 浏览器 API。
 * 下游：任意客户端组件；典型用途为动画启停与曝光类埋点的触发依据。
 *
 * 关键设计决策：两个 hook 都遵循“SSR 安全初值 -> 挂载后同步真实值 ->
 * 卸载移除监听”的生命周期配对，杜绝监听器泄漏与水合不一致。
 *
 * 特殊约束：IntersectionObserver 缺失的环境（老旧 WebView）下
 * useElementInView 恒返回 false，调用方需容忍该降级。
 */

/**
 * 订阅系统减少动效偏好；服务端与不支持 matchMedia 的环境默认关闭。
 *
 * @returns true 表示用户要求减弱动画；SSR 阶段恒为 false（水合后自动纠正）。
 * @sideeffect 注册 matchMedia change 监听，cleanup 成对移除。
 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(media.matches);
    // 先同步再订阅：否则首帧只能拿到初值 false，直到系统设置变化才被纠正。
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  return reduced;
}

/**
 * 用稳定的 root margin/threshold 观察元素是否进入指定视口范围。
 *
 * @param ref - 目标元素引用；元素未挂载时保持 false。
 * @param rootMargin - 视口扩张量（如 "400px"），提前一个缓冲带判定为可见。
 * @param threshold - 0~1 的交叉比例阈值；0 即边缘相接即触发。
 * @returns 是否在视口范围内；观察器缺失或元素不存在时恒为 false。
 * @sideeffect 创建 IntersectionObserver 并在 cleanup 中 disconnect。
 */
export function useElementInView<T extends Element>(
  ref: RefObject<T | null>,
  rootMargin = "0px",
  threshold = 0,
): boolean {
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const element = ref.current;
    // ref 可能晚于 effect 挂载；观察器缺失时直接放弃，保持 false 降级。
    if (!element || typeof IntersectionObserver === "undefined")
      return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { rootMargin, threshold },
    );
    observer.observe(element);
    return () => observer.disconnect();
    // 配置项进入依赖：margin/threshold 变化必须重建 observer 才能生效。
  }, [ref, rootMargin, threshold]);

  return inView;
}
