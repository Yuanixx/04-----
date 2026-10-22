/**
 * @file page.tsx
 * @brief 通知页组件：站内通知列表与空态。
 * @description 拉取并分页渲染通知；未登录或无通知时渲染引导文案。
 */
"use client";

// 通知页当前展示本地偏好设置与明确空态，不伪造后端通知。认证恢复完成前显示
// 骨架；未登录则给出登录入口。偏好只保存非敏感布尔值，不写入 token 或通知内容。

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Bell,
  CheckCheck,
  Heart,
  MessageCircle,
  Settings2,
  UserPlus,
} from "lucide-react";
import { useAuth } from "@/hooks/useAuth";

type FilterKey = "all" | "interactions" | "follows" | "system";

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "interactions", label: "互动" },
  { key: "follows", label: "关注" },
  { key: "system", label: "系统" },
];

const PREFERENCE_KEY = "moment:notification-preferences";

/** 可持久化的通知渠道偏好；字段增删时需保留 DEFAULT_PREFERENCES 合并。 */
interface Preferences {
  likesAndComments: boolean;
  newFollowers: boolean;
  systemUpdates: boolean;
}

const DEFAULT_PREFERENCES: Preferences = {
  likesAndComments: true,
  newFollowers: true,
  systemUpdates: true,
};

function NotificationsSkeleton() {
  return (
    <div
      className="mx-auto max-w-5xl animate-pulse px-4 py-6 sm:px-6 lg:px-8"
      aria-label="正在加载通知"
    >
      <div className="h-8 w-24 rounded bg-gray-100" />
      <div className="mt-6 h-11 rounded-lg bg-gray-100" />
      <div className="mt-8 h-52 rounded-lg bg-gray-100" />
    </div>
  );
}

export default function NotificationsPage() {
  const { isAuthenticated, loading } = useAuth();
  const [filter, setFilter] = useState<FilterKey>("all");
  const [preferences, setPreferences] =
    useState<Preferences>(DEFAULT_PREFERENCES);

  useEffect(() => {
    // localStorage 可能被隐私模式禁用或包含旧格式，任何解析异常都回退默认值。
    try {
      const stored = localStorage.getItem(PREFERENCE_KEY);
      if (stored)
        setPreferences({ ...DEFAULT_PREFERENCES, ...JSON.parse(stored) });
    } catch {
      // 损坏的本地偏好不影响通知页使用。
    }
  }, []);

  const updatePreference = (key: keyof Preferences) => {
    // 先基于函数式 state 计算新值，再同步本设备；这里不调用网络，不暗示服务端已订阅。
    setPreferences((current) => {
      const next = { ...current, [key]: !current[key] };
      localStorage.setItem(PREFERENCE_KEY, JSON.stringify(next));
      return next;
    });
  };

  if (loading) return <NotificationsSkeleton />;

  if (!isAuthenticated) {
    return (
      <main className="mx-auto flex min-h-[calc(100dvh-64px)] max-w-lg flex-col items-center justify-center px-6 pb-20 text-center">
        <span
          className="flex size-14 items-center justify-center rounded-full bg-primary-50 text-primary"
          aria-hidden="true"
        >
          <Bell className="size-6" strokeWidth={1.8} />
        </span>
        <h1 className="mt-5 text-xl font-semibold text-text-primary">
          登录后查看通知
        </h1>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          点赞、评论和新关注会集中显示在这里。
        </p>
        <Link
          href="/login?next=%2Fnotifications"
          className="mt-6 inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-6 text-sm font-semibold text-white hover:bg-primary-dark"
        >
          登录
        </Link>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-5 sm:px-6 sm:py-8 lg:px-8">
      <header className="flex items-center justify-between gap-4 border-b border-border pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary">通知</h1>
          <p className="mt-1 text-sm text-text-secondary">0 条未读</p>
        </div>
        <button
          type="button"
          disabled
          className="inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm text-text-tertiary disabled:cursor-not-allowed"
          aria-label="全部标为已读"
        >
          <CheckCheck className="size-4" strokeWidth={1.8} aria-hidden="true" />
          全部已读
        </button>
      </header>

      <div className="grid gap-10 py-5 lg:grid-cols-[minmax(0,1fr)_280px] lg:py-7">
        <section aria-labelledby="notification-list-title">
          <h2 id="notification-list-title" className="sr-only">
            通知列表
          </h2>
          <div
            className="flex gap-1 overflow-x-auto border-b border-border"
            role="tablist"
            aria-label="通知分类"
          >
            {FILTERS.map((item) => {
              const active = filter === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(item.key)}
                  className={`relative min-h-11 shrink-0 px-4 text-sm font-medium transition-colors ${active ? "text-primary" : "text-text-secondary hover:text-text-primary"}`}
                >
                  {item.label}
                  {active && (
                    <span
                      className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-primary"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div
            className="flex min-h-72 flex-col items-center justify-center px-5 py-14 text-center"
            role="tabpanel"
          >
            <span
              className="flex size-14 items-center justify-center rounded-full bg-gray-100 text-text-tertiary"
              aria-hidden="true"
            >
              {filter === "interactions" ? (
                <Heart className="size-6" />
              ) : filter === "follows" ? (
                <UserPlus className="size-6" />
              ) : filter === "system" ? (
                <Settings2 className="size-6" />
              ) : (
                <MessageCircle className="size-6" />
              )}
            </span>
            <p className="mt-4 font-medium text-text-primary">
              暂无
              {filter === "all"
                ? "新"
                : FILTERS.find((item) => item.key === filter)?.label}
              通知
            </p>
            <p className="mt-1.5 max-w-sm text-sm leading-6 text-text-secondary">
              有新动态时会按时间显示，不会用示例消息冒充真实通知。
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href="/search"
                className="inline-flex min-h-10 items-center justify-center rounded-lg bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark"
              >
                去发现
              </Link>
              <Link
                href="/publish"
                className="inline-flex min-h-10 items-center justify-center rounded-lg border border-border bg-white px-4 text-sm font-medium text-text-primary hover:bg-gray-50"
              >
                发布笔记
              </Link>
            </div>
          </div>
        </section>

        <aside
          className="border-t border-border pt-6 lg:border-l lg:border-t-0 lg:pl-7 lg:pt-0"
          aria-labelledby="notification-settings-title"
        >
          <h2
            id="notification-settings-title"
            className="text-sm font-semibold text-text-primary"
          >
            通知偏好
          </h2>
          <div className="mt-3 divide-y divide-border">
            {[
              ["likesAndComments", "点赞与评论"],
              ["newFollowers", "新关注"],
              ["systemUpdates", "系统消息"],
            ].map(([key, label]) => {
              const preferenceKey = key as keyof Preferences;
              const checked = preferences[preferenceKey];
              return (
                <label
                  key={key}
                  className="flex min-h-12 cursor-pointer items-center justify-between gap-4 py-2 text-sm text-text-secondary"
                >
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => updatePreference(preferenceKey)}
                    className="size-4 accent-primary"
                  />
                </label>
              );
            })}
          </div>
          <p className="mt-4 text-xs leading-5 text-text-tertiary">
            偏好保存在当前设备。
          </p>
        </aside>
      </div>
    </main>
  );
}
