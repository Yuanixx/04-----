/**
 * @file use-theme.ts
 * @brief 主题 hook：明暗模式的读写与持久化。
 * @description localStorage 持久化用户偏好；SSR 首屏以内联脚本提前挂类名避免闪烁。
 */
'use client';

/**
 * 明暗主题（客户端 hook）。
 * 默认 dark（与旧站一致）；localStorage 读写全部容错，
 * 隐私模式/存储禁用时静默降级为会话内切换。
 */
import { useCallback, useEffect, useState } from 'react';

const THEME_STORAGE_KEY = 'moment-docs-theme';

function readSavedTheme(): 'dark' | 'light' | null {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

function persistTheme(theme: 'dark' | 'light'): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // WHY: 隐私模式 / 存储禁用时静默降级，主题只在会话内生效
  }
}

export function useTheme(): { theme: 'dark' | 'light'; toggleTheme: () => void } {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');

  useEffect(() => {
    setTheme(readSavedTheme() ?? 'dark');
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    persistTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((current) => (current === 'dark' ? 'light' : 'dark'));
  }, []);

  return { theme, toggleTheme };
}
