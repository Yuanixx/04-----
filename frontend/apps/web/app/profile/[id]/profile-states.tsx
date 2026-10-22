/**
 * @file profile-states.tsx
 * @brief 主页状态占位组件：骨架屏、空态与错误态。
 * @description 统一的加载/空/错三态视觉；错误态提供重试回调 prop。
 */
/** 主页的骨架屏、错误态与空态展示，与正常布局同构以避免加载完成时跳动。 */
import { AlertCircle, BookOpen, Heart, UserRound } from "lucide-react";
import type { ProfileTab, ProfileTabKey } from "./types";

function ProfileSkeletonCard() {
  return (
    <div className="card mb-6 p-6 sm:p-8">
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-start">
        <div className="h-24 w-24 shrink-0 rounded-full bg-gray-100 ring-4 ring-white" />
        <div className="flex-1 space-y-3 text-center sm:text-left">
          <div className="mx-auto h-6 w-36 rounded-lg bg-gray-100 sm:mx-0" />
          <div className="mx-auto h-4 w-64 rounded-lg bg-gray-100 sm:mx-0" />
          <div className="flex flex-wrap justify-center gap-2 sm:justify-start">
            {[1, 2, 3].map((item) => (
              <div key={item} className="h-6 w-16 rounded-full bg-gray-100" />
            ))}
          </div>
          <div className="flex justify-center gap-6 pt-2 sm:justify-start">
            {[1, 2, 3].map((item) => (
              <div key={item} className="space-y-1.5 text-center">
                <div className="mx-auto h-5 w-12 rounded bg-gray-100" />
                <div className="mx-auto h-3 w-8 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        </div>
        <div className="mt-2 h-10 w-48 shrink-0 rounded-xl bg-gray-100 sm:mt-0" />
      </div>
    </div>
  );
}

function ProfileSkeletonGrid() {
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
      {Array.from({ length: 8 }, (_, index) => (
        <div
          key={index}
          className="overflow-hidden rounded-lg border border-border bg-surface"
        >
          <div className="aspect-[4/5] bg-gray-100" />
          <div className="space-y-2 p-3">
            <div className="h-3 w-3/4 rounded bg-gray-100" />
            <div className="h-3 w-1/2 rounded bg-gray-100" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ProfileSkeleton() {
  return (
    <div className="mx-auto max-w-5xl animate-pulse px-4 py-6 sm:px-6 lg:px-8">
      <ProfileSkeletonCard />
      <div className="mb-6 flex items-center gap-6 border-b border-border">
        {[1, 2, 3].map((item) => (
          <div key={item} className="mb-3 h-5 w-12 rounded bg-gray-100" />
        ))}
      </div>
      <ProfileSkeletonGrid />
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto max-w-4xl px-6">
      <div className="flex flex-col items-center justify-center py-24 text-center">
        <div
          className="mb-4 flex size-14 items-center justify-center rounded-full bg-red-50 text-semantic-error"
          aria-hidden="true"
        >
          <AlertCircle className="size-6" />
        </div>
        <p className="mb-4 text-sm text-text-secondary">{message}</p>
        <button
          type="button"
          onClick={onRetry}
          className="btn-secondary text-sm"
        >
          重新加载
        </button>
      </div>
    </div>
  );
}

export function MissingProfile() {
  return (
    <div className="mx-auto flex min-h-[55vh] max-w-4xl flex-col items-center justify-center px-6 text-center">
      <div
        className="mb-4 flex size-14 items-center justify-center rounded-full bg-gray-100 text-text-tertiary"
        aria-hidden="true"
      >
        <AlertCircle className="size-6" />
      </div>
      <p className="mb-1 text-sm text-text-secondary">用户不存在</p>
      <p className="text-xs text-text-tertiary">该用户可能已注销或地址有误</p>
    </div>
  );
}

const EMPTY_ICONS: Record<ProfileTabKey, typeof BookOpen> = {
  notes: BookOpen,
  likes: Heart,
  collections: UserRound,
};
const EMPTY_TEXT: Record<ProfileTabKey, string> = {
  notes: "还没有发布笔记",
  likes: "还没有赞过笔记",
  collections: "还没有收藏笔记",
};

export function EmptyState({ tab }: { tab: ProfileTab }) {
  const Icon = EMPTY_ICONS[tab.key];
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <div
        className="mb-4 flex size-14 items-center justify-center rounded-full bg-gray-100 text-text-tertiary"
        aria-hidden="true"
      >
        <Icon className="size-6" />
      </div>
      <p className="text-sm text-text-tertiary">{EMPTY_TEXT[tab.key]}</p>
    </div>
  );
}
