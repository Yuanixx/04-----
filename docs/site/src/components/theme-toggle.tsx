/**
 * @file theme-toggle.tsx
 * @brief 主题切换组件：明暗模式的切换按钮。
 * @description 调用 use-theme 切换并持久化偏好；尊重系统 prefers-color-scheme 初始值。
 */
'use client';

/**
 * 明暗主题切换按钮。
 *
 * 职责：提供全站主题切换的唯一 UI 入口，点击翻转明暗主题。
 * 在门户中的角色：常驻导航栏的 icon-btn 图标按钮，任意页面可见可点。
 * 数据来源与消费方：useTheme()（@/lib/use-theme）——主题状态真身在该
 *                   hook 内（写 documentElement.dataset.theme 并持久化到
 *                   localStorage，key 为 moment-docs-theme，默认 dark）；
 *                   本组件只读状态、转发动作，不持有任何主题数据。
 * 关键设计决策：组件自身零状态。保证全站单一状态源，即使多处挂载
 *               也不会出现控件间主题显示漂移。
 * 约束：必须在 useTheme 可用范围内渲染；title 与 aria-label 必须成对
 *       更新，保证悬停提示与读屏播报一致。
 */
import { useTheme } from '@/lib/use-theme';

/**
 * 渲染主题切换按钮。
 *
 * 功能：按当前主题显示 ◑/◐ 字形；点击调用 toggleTheme 翻转主题，
 *       按钮文案始终描述"目标主题"（暗色态提示切换到亮色，反之亦然）。
 * 参数：无 props。
 * 返回：button.icon-btn 元素。
 * 副作用：点击经 toggleTheme 间接触发 DOM dataset 写入与 localStorage
 *         持久化（均在 use-theme 内完成并已容错）。
 * 抛错：无——存储禁用时由 use-theme 静默降级为会话内生效。
 */
export function ThemeToggle(): React.ReactElement {
  const { theme, toggleTheme } = useTheme();
  return (
    <button
      type="button"
      className="icon-btn"
      onClick={toggleTheme}
      title={theme === 'dark' ? '切换到亮色' : '切换到暗色'}
      aria-label={theme === 'dark' ? '切换到亮色' : '切换到暗色'}
    >
      {theme === 'dark' ? '◑' : '◐'}
    </button>
  );
}
