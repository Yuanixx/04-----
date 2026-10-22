/**
 * @file profile-header.tsx
 * @brief 主页头部组件：头像、昵称、统计与关注按钮。
 * @description props 为资料视图模型与关注回调；本人视角显示编辑入口而非关注按钮。
 */
/**
 * 主页头部：头像、统计、关注按钮与资料编辑表单。
 * 编辑态（editing/draft/saving）由 useProfileEditor 管理，本组件只转发事件。
 */
import Link from "next/link";
import { Pencil, Plus, X } from "lucide-react";
import type { FormEvent } from "react";
import { formatCount } from "./profile-model";
import { ProfileEditForm } from "./profile-edit-form";
import type { ProfileDraft, UserProfile } from "./types";

export interface ProfileHeaderProps {
  profile: UserProfile;
  viewerId: number | null;
  following: boolean;
  followPending: boolean;
  followError: string;
  onToggleFollow: () => void;
  editing: boolean;
  draft: ProfileDraft;
  profileSaving: boolean;
  profileSaveError: string;
  onStartEditing: () => void;
  onCancelEditing: () => void;
  onDraftChange: (field: keyof ProfileDraft, value: string) => void;
  onSaveProfile: (event: FormEvent<HTMLFormElement>) => void;
}

function ProfileAvatar({ profile }: { profile: UserProfile }) {
  return (
    <div className="relative shrink-0">
      <div className="h-24 w-24 overflow-hidden rounded-full shadow-lg ring-4 ring-white">
        {profile.avatarUrl ? (
          <img
            src={profile.avatarUrl}
            alt={profile.nickname}
            className="h-full w-full object-cover"
            width={96}
            height={96}
            decoding="async"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-primary text-2xl font-bold text-white">
            {profile.nickname.trim().charAt(0) || "用"}
          </div>
        )}
      </div>
      {profile.status === "BANNED" && (
        <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-semantic-error px-2.5 py-0.5 text-[11px] font-medium text-white shadow-sm">
          已封禁
        </div>
      )}
    </div>
  );
}

function ProfileStats({ profile }: { profile: UserProfile }) {
  const stats = [
    { value: profile.stats.noteCount, label: "笔记" },
    { value: profile.stats.followerCount, label: "粉丝" },
    { value: profile.stats.followingCount, label: "关注" },
    { value: profile.stats.likeReceivedCount, label: "获赞" },
  ];
  return (
    <div className="mt-4 flex justify-center gap-6 sm:justify-start sm:gap-8">
      {stats.map((stat) => (
        <div key={stat.label} className="text-center sm:text-left">
          <div className="text-lg font-bold tabular-nums text-text-primary">
            {formatCount(stat.value)}
          </div>
          <div className="mt-0.5 text-caption text-text-tertiary">
            {stat.label}
          </div>
        </div>
      ))}
    </div>
  );
}

function OwnerActions({
  editing,
  onStart,
  onCancel,
}: Pick<ProfileHeaderProps, "editing"> & {
  onStart: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="mt-3 flex w-full shrink-0 flex-col gap-2 sm:mt-0 sm:w-auto">
      <button
        type="button"
        onClick={editing ? onCancel : onStart}
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-border px-5 py-2.5 text-center text-sm font-medium text-text-primary hover:bg-gray-50"
      >
        {editing ? (
          <X className="size-4" aria-hidden="true" />
        ) : (
          <Pencil className="size-4" aria-hidden="true" />
        )}
        {editing ? "取消编辑" : "编辑资料"}
      </button>
      <Link
        href="/publish"
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-center text-sm font-medium text-white hover:bg-primary-dark"
      >
        <Plus className="size-4" aria-hidden="true" />
        发布笔记
      </Link>
    </div>
  );
}

function FollowAction({
  following,
  pending,
  error,
  onToggle,
}: {
  following: boolean;
  pending: boolean;
  error: string;
  onToggle: () => void;
}) {
  return (
    <div className="mt-3 flex w-full shrink-0 flex-col gap-2 sm:mt-0 sm:w-auto">
      <button
        type="button"
        onClick={onToggle}
        disabled={pending}
        aria-busy={pending}
        className={`${following ? "btn-secondary" : "btn-primary"} w-full rounded-xl px-5 py-2.5 text-sm sm:w-auto`}
      >
        {pending ? "处理中…" : following ? "已关注" : "关注"}
      </button>
      {error && (
        <p className="max-w-48 text-xs text-semantic-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function ProfileHeader(props: ProfileHeaderProps) {
  const { profile, viewerId, editing, draft, profileSaving, profileSaveError } =
    props;
  return (
    <section className="card mb-6 p-5 sm:p-8" aria-labelledby="profile-name">
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-start">
        <ProfileAvatar profile={profile} />
        <div className="min-w-0 flex-1 text-center sm:text-left">
          <h1
            id="profile-name"
            className="text-xl font-semibold text-text-primary"
          >
            {profile.nickname}
          </h1>
          <p className="mt-3 max-w-lg text-body leading-relaxed text-text-secondary">
            {profile.bio || "这个人很懒，什么都没写"}
          </p>
          <ProfileStats profile={profile} />
        </div>
        {viewerId === profile.id ? (
          <OwnerActions
            editing={editing}
            onStart={props.onStartEditing}
            onCancel={props.onCancelEditing}
          />
        ) : (
          <FollowAction
            following={props.following}
            pending={props.followPending}
            error={props.followError}
            onToggle={props.onToggleFollow}
          />
        )}
      </div>
      {viewerId === profile.id && editing && (
        <ProfileEditForm
          draft={draft}
          saving={profileSaving}
          error={profileSaveError}
          onChange={props.onDraftChange}
          onSubmit={props.onSaveProfile}
        />
      )}
    </section>
  );
}
