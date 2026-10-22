/**
 * @file note-content.tsx
 * @brief 笔记正文渲染组件：段落文本的安全展示。
 * @description 只做纯文本渲染不做 HTML 注入（防 XSS）；空内容渲染占位态。
 */
/**
 * 详情页正文区展示组件：标题、作者行、标签、正文与操作栏。
 * 全部为受控展示，点赞/关注状态由 useNoteInteractions 上提管理。
 */
import {
  Heart,
  MapPin,
  MessageCircle,
  MoreHorizontal,
  Share2,
} from "lucide-react";
import { formatCount, formatTime } from "./formatters";
import { Avatar, FollowButton, StatusBadge } from "./note-primitives";
import type { NoteDetail } from "./types";

interface FollowStateProps {
  followed: boolean;
  disabled: boolean;
  onToggleFollow: () => void;
}

function NoteAuthorRow({
  note,
  followed,
  disabled,
  onToggleFollow,
}: { note: NoteDetail } & FollowStateProps) {
  const bio =
    note.author.bio.length > 30
      ? `${note.author.bio.slice(0, 30)}...`
      : note.author.bio;
  return (
    <div className="mb-4 flex items-center justify-between">
      <div className="flex items-center gap-3">
        <Avatar src={note.author.avatar} name={note.author.name} />
        <div>
          <div className="flex items-center gap-2">
            <span className="text-small font-semibold text-text-primary">
              {note.author.name}
            </span>
            <time
              className="text-caption text-text-tertiary"
              dateTime={note.createdAt}
            >
              {formatTime(note.createdAt)}
            </time>
          </div>
          <p className="mt-0.5 text-caption leading-snug text-text-tertiary">
            {bio}
          </p>
        </div>
      </div>
      <FollowButton
        followed={followed}
        disabled={disabled}
        compact
        onClick={onToggleFollow}
      />
    </div>
  );
}

function NoteTags({ note }: { note: NoteDetail }) {
  return (
    <div className="mb-5 flex flex-wrap items-center gap-3">
      <StatusBadge status={note.status} />
      {note.tags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {note.tags.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center rounded-full border border-primary-100/50 bg-primary-50 px-2.5 py-0.5 text-caption font-medium text-primary"
            >
              #{tag}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function NoteContent({
  note,
  ...follow
}: { note: NoteDetail } & FollowStateProps) {
  return (
    <>
      <h1 className="mb-4 text-[22px] font-bold leading-[1.3] tracking-tight text-text-primary">
        {note.title}
      </h1>
      <NoteAuthorRow note={note} {...follow} />
      <NoteTags note={note} />
      <div className="mb-6 whitespace-pre-wrap text-body leading-[1.85] text-text-secondary">
        {note.content}
      </div>
      {note.location && (
        <div className="mb-6 flex items-center gap-1.5 text-small text-text-tertiary">
          <MapPin className="h-4 w-4" aria-hidden="true" />
          <span>{note.location}</span>
        </div>
      )}
    </>
  );
}

interface NoteActionsProps {
  liked: boolean;
  likeCount: number;
  commentCount: number;
  disabled: boolean;
  onToggleLike: () => void;
}

export function NoteActions({
  liked,
  likeCount,
  commentCount,
  disabled,
  onToggleLike,
}: NoteActionsProps) {
  const secondary =
    "flex items-center gap-2 rounded-xl bg-neutral px-4 py-2.5 text-small font-medium text-text-tertiary transition-all duration-200 hover:bg-gray-100 hover:text-text-secondary active:scale-90 focus-visible:outline-2 focus-visible:outline-primary/50";
  return (
    <>
      <hr className="mb-4 border-border" />
      <div className="mb-8 flex items-center justify-between py-4">
        <button
          type="button"
          onClick={onToggleLike}
          disabled={disabled}
          className={`flex items-center gap-2 rounded-xl px-5 py-2.5 text-small font-medium transition-all duration-200 active:scale-90 focus-visible:outline-2 focus-visible:outline-accent/50 disabled:cursor-not-allowed disabled:opacity-50 ${liked ? "bg-accent-50 text-accent shadow-sm" : "bg-neutral text-text-tertiary hover:bg-gray-100 hover:text-text-secondary"}`}
          aria-label={liked ? "取消点赞" : "点赞"}
        >
          <Heart
            className={`h-5 w-5 transition-transform duration-200 ${liked ? "scale-110" : ""}`}
            fill={liked ? "currentColor" : "none"}
            strokeWidth={liked ? 0 : 1.5}
            aria-hidden="true"
          />
          <span>{formatCount(likeCount)}</span>
        </button>
        <button type="button" className={secondary}>
          <MessageCircle className="h-5 w-5" aria-hidden="true" />
          <span>评论 {commentCount}</span>
        </button>
        <button type="button" className={secondary}>
          <Share2 className="h-5 w-5" aria-hidden="true" />
          <span>分享</span>
        </button>
        <button
          type="button"
          className="flex h-10 w-10 items-center justify-center rounded-xl text-text-tertiary transition-all duration-200 hover:bg-gray-100 hover:text-text-secondary active:scale-90 focus-visible:outline-2 focus-visible:outline-primary/50"
          aria-label="更多操作"
        >
          <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
      <hr className="mb-8 border-border" />
    </>
  );
}

export function NoteAuthorCard({
  note,
  followed,
  disabled,
  onToggleFollow,
}: { note: NoteDetail } & FollowStateProps) {
  return (
    <div className="mb-10 flex items-center gap-4 rounded-xl border border-border bg-surface p-5 transition-all duration-200 hover:shadow-sm sm:gap-5 sm:p-6">
      <Avatar src={note.author.avatar} name={note.author.name} size="lg" />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2">
          <h4 className="text-body font-bold text-text-primary">
            {note.author.name}
          </h4>
          {/* 演示数据约定：作者 101 是笔记归属者，仅用于展示"笔记作者"徽标；
              真实归属判断应由后端返回，不能依赖这个硬编码 ID。 */}
          {note.author.id === 101 && (
            <span className="inline-flex items-center rounded-full border border-primary-100/50 bg-primary-50 px-2 py-0.5 text-caption font-medium text-primary">
              笔记作者
            </span>
          )}
        </div>
        <p className="mb-2 line-clamp-2 text-small leading-relaxed text-text-secondary">
          {note.author.bio}
        </p>
        <div className="flex items-center gap-4 text-caption text-text-tertiary">
          <span>
            <strong className="font-semibold text-text-secondary">
              {note.author.noteCount}
            </strong>{" "}
            篇笔记
          </span>
          <span>
            <strong className="font-semibold text-text-secondary">
              {formatCount(note.author.followerCount)}
            </strong>{" "}
            关注者
          </span>
        </div>
      </div>
      <FollowButton
        followed={followed}
        disabled={disabled}
        onClick={onToggleFollow}
      />
    </div>
  );
}
