/**
 * @file keyboard-shortcuts.tsx
 * @brief 键盘快捷键组件：全局按键监听与帮助面板。
 * @description 注册导航/搜索快捷键并在输入框聚焦时豁免；卸载移除监听防泄漏。
 */
'use client';

/**
 * 全局键盘快捷键（无渲染副作用组件）。
 *
 * 职责：注册 document 级 keydown 监听：'/' 聚焦搜索框、Esc 清空并失焦、
 *       '[' / ']' 在阅读器内翻至上/下一篇。
 * 在门户中的角色：根 layout 挂载的单例组件（返回 null），是门户键盘
 *                 可达性的唯一入口，本身不渲染任何 UI。
 * 数据来源与消费方：运行时 DOM 契约——两个约定 id 的搜索框（首页
 *                   library-search / 阅读器 reader-search）与 .reader-nav
 *                   内 a.prev / a.next 链接；路由信息来自 usePathname。
 * 关键设计决策：直接操作 DOM 而非走 React 受控状态。搜索框是非受控原生
 *               输入，Esc 直改 value 后 React 无感知，必须手动派发冒泡的
 *               input 事件通知过滤逻辑；翻页复用链接 click，继承 Next.js
 *               客户端路由行为而非重复实现跳转。
 * 约束：依赖上述 DOM 契约——id 或类名改动会导致快捷键静默失效
 *       （元素缺失时对应分支直接忽略，不报错）。
 */
import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

// 两页搜索框分属不同组件渲染，id 是跨组件 DOM 契约，改名需两处同步。
const HOME_SEARCH_ID = 'library-search';
const READER_SEARCH_ID = 'reader-search';

/**
 * 挂载全局快捷键监听；组件本身不渲染任何内容。
 *
 * 功能：'/' 聚焦当前页搜索框（焦点已在框内则放行，不影响正常输入
 *       斜杠字符）；Esc 清空搜索框并失焦；阅读器内 '[' / ']' 触发
 *       上/下一篇链接点击。
 * 参数：无 props。
 * 返回：恒为 null（纯副作用组件）。
 * 副作用：document keydown 监听的挂载/卸载；程序化 focus() 与 click()；
 *         直改搜索框 value 并派发冒泡 input 事件。
 * 抛错：无；目标元素缺失时对应分支静默跳过。
 */
export function KeyboardShortcuts(): null {
  const pathname = usePathname();
  const inReader = pathname.startsWith('/docs/');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const searchId = inReader ? READER_SEARCH_ID : HOME_SEARCH_ID;
      const searchInput = document.getElementById(searchId) as HTMLInputElement | null;
      // 仅当焦点不在搜索框时抢占 '/'，保证输入框内可正常键入斜杠字符。
      if (event.key === '/' && searchInput && document.activeElement !== searchInput) {
        event.preventDefault();
        searchInput.focus();
      }
      // 非受控输入直改 value 后 React 无感知，必须派发冒泡 input 事件，
      // 搜索过滤逻辑才会按空串重算并清空结果。
      if (event.key === 'Escape' && searchInput && document.activeElement === searchInput) {
        searchInput.value = '';
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        searchInput.blur();
      }
      // 翻页快捷键仅在阅读器启用；首页没有 prev/next 导航语义。
      if (!inReader) return;
      // 模拟点击复用 <Link> 自身的客户端路由，避免重复实现跳转与 URL 拼接。
      if (event.key === '[') {
        document.querySelector<HTMLAnchorElement>('.reader-nav a.prev')?.click();
      }
      if (event.key === ']') {
        document.querySelector<HTMLAnchorElement>('.reader-nav a.next')?.click();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    // 路由切换时重建监听，闭包内的 inReader 才与当前页面保持一致。
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [inReader]);

  return null;
}
