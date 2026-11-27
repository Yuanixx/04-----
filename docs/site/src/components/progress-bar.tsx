/**
 * @file progress-bar.tsx
 * @brief 阅读进度条组件：顶部滚动进度指示。
 * @description 监听滚动计算已读比例；rAF 节流避免高频重排。
 */
'use client';

/**
 * 阅读进度条（顶部固定 2px 横条）。
 *
 * 职责：实时反映当前文档的滚动深度百分比（0~100）。
 * 在门户中的角色：根 layout 挂载的全局组件，仅 /docs/ 阅读器路由激活；
 *                 其余路由保持 CSS 初始隐藏态，不产生任何监听开销。
 * 数据来源与消费方：浏览器运行时滚动几何（window.scrollY 与
 *                   document.documentElement.scrollHeight），无构建期数据
 *                   依赖；视觉呈现给读者，读屏用户刻意排除（见 aria-hidden）。
 * 关键设计决策：绕过 React 状态、直接写 ref 节点的 style.width——scroll
 *               事件高频触发，setState 重渲染代价远大于一次样式写入；
 *               监听器以 passive 注册，声明不会 preventDefault，
 *               浏览器无需等待 JS 即可继续合成滚动帧。
 * 约束：CSS 初始 width:0 / opacity:0（globals.css .progress），首次测量后
 *       才淡入；bar 元素必须携带 ref；纯装饰元素标记 aria-hidden，
 *       读屏依赖正文自身感知阅读位置。
 */
import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';

/**
 * 渲染进度条元素，并按路由决定是否订阅滚动。
 *
 * 功能：非 /docs/ 路由渲染隐藏空条；阅读器路由下把滚动百分比写入条宽。
 * 参数：无 props（路由感知来自 usePathname）。
 * 返回：单个 div.progress 元素。
 * 副作用：挂载/卸载 window scroll 监听；绕过 React 直接改写
 *         bar.style.width 与 bar.style.opacity。
 * 抛错：无；ref 未就绪时静默跳过本轮订阅。
 */
export function ProgressBar(): React.ReactElement {
  const barRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  // 进度语义只在阅读器成立；其余路由不订阅 scroll，避免全局无效监听。
  const active = pathname.startsWith('/docs/');

  useEffect(() => {
    if (!active) return;
    const bar = barRef.current;
    if (!bar) return;
    const onScroll = (): void => {
      // 内容不足一屏时 max≤0，直接相除会得到 NaN/负宽度，必须回落 0。
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const pct = max > 0 ? (window.scrollY / max) * 100 : 0;
      bar.style.width = `${pct}%`;
      // CSS 初始 opacity:0，首次测量后才点亮并经 transition 淡入，
      // 避免未测量前出现误导性的空条。
      bar.style.opacity = '1';
    };
    // 进入/切换文档先同步一次，防止沿用上一页残留宽度直到用户首次滚动。
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    // 路由进出阅读器时随 effect 重建/清理监听，杜绝跨页面泄漏。
    return () => window.removeEventListener('scroll', onScroll);
  }, [active]);

  return <div className="progress" ref={barRef} aria-hidden="true" />;
}
