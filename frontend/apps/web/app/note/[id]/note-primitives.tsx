/**
 * @file note-primitives.tsx
 * @brief 笔记页基础 UI 原子：头像、按钮、徽标等无状态小组件。
 * @description 纯展示原子组件，不含业务逻辑与请求；供详情页各区块复用保持视觉一致。
 */
/** 详情页基础 UI 原子：头像、状态徽标、关注按钮。 */
import type { NoteDetail } from "./types";

const AVATAR_SIZES = {
  sm: "w-8 h-8",
  md: "w-10 h-10",
  lg: "w-14 h-14",
} as const;

/**
 * 头像：无图时用首字符 + 确定性色相生成占位（首尾字符哈希 → HSL），
 * 同名用户颜色稳定，避免每次渲染跳变。
 */
export function Avatar({
  src,
  name,
  size = "md",
}: {
  src?: string;
  name: string;
  size?: keyof typeof AVATAR_SIZES;
}) {
  if (src) {
    return (
      <img
        src={src}
        alt={name}
        className={`${AVATAR_SIZES[size]} shrink-0 select-none rounded-full object-cover`}
      />
    );
  }
  const hue =
    (name.charCodeAt(0) * 37 + name.charCodeAt(name.length - 1 || 0) * 13) %
    360;
  return (
    <span
      className={`${AVATAR_SIZES[size]} flex shrink-0 select-none items-center justify-center rounded-full text-small font-bold text-white`}
      style={{ backgroundColor: `hsl(${hue}, 65%, 60%)` }}
      aria-hidden="true"
    >
      {name.charAt(0)}
    </span>
  );
}

const STATUS_CONFIG: Record<
  NoteDetail["status"],
  { label: string; classes: string }
> = {
  APPROVED: {
    label: "已发布",
    classes:
      "bg-semantic-success/10 text-semantic-success border-semantic-success/20",
  },
  PENDING: {
    label: "审核中",
    classes:
      "bg-semantic-warning/10 text-semantic-warning border-semantic-warning/20",
  },
  REJECTED: {
    label: "未通过",
    classes:
      "bg-semantic-error/10 text-semantic-error border-semantic-error/20",
  },
};

export function StatusBadge({ status }: { status: NoteDetail["status"] }) {
  const config = STATUS_CONFIG[status];
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-caption font-medium ${config.classes}`}
    >
      {config.label}
    </span>
  );
}

interface FollowButtonProps {
  followed: boolean;
  disabled: boolean;
  compact?: boolean;
  onClick: () => void;
}

export function FollowButton({
  followed,
  disabled,
  compact = false,
  onClick,
}: FollowButtonProps) {
  const spacing = compact ? "px-4 py-1.5 text-caption" : "px-5 py-2 text-small";
  const color = followed
    ? "border border-border bg-neutral text-text-tertiary hover:bg-gray-100"
    : "bg-primary text-white shadow-sm hover:bg-primary-dark";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`shrink-0 rounded-lg font-medium transition-all duration-200 ease-[cubic-bezier(0.65,0,0.35,1)] active:scale-90 focus-visible:outline-2 focus-visible:outline-primary/50 disabled:cursor-not-allowed disabled:opacity-50 ${spacing} ${color}`}
    >
      {followed ? "已关注" : "+ 关注"}
    </button>
  );
}
