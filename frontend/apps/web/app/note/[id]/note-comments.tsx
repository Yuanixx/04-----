/**
 * @file note-comments.tsx
 * @brief 评论区组件：顶层评论列表、回复展开与发表框。
 * @description 渲染评论两级结构并提交新评论/回复；props 为评论分页数据与回调。发表失败保留输入内容避免丢失。
 */
/**
 * 评论区的展示组件：回复默认折叠到前 2 条，展开状态由父级
 * useNoteDisplay 的 expandedReplies 集合管理（本组件无状态）。
 */
import { ChevronDown, Heart, MessageCircle } from "lucide-react";
import { formatTime } from "./formatters";
import { Avatar } from "./note-primitives";
import type { NoteComment, NoteReply } from "./types";

function CommentControls({ likes }: { likes: number }) {
  return (
    <div className="flex items-center gap-4 text-caption">
      <button
        type="button"
        className="flex items-center gap-1 rounded-sm text-text-tertiary transition-colors duration-200 hover:text-accent focus-visible:outline-2 focus-visible:outline-accent/50"
      >
        <Heart className="h-3.5 w-3.5" aria-hidden="true" />
        {likes > 0 && <span>{likes}</span>}
      </button>
      <button
        type="button"
        className="rounded-sm text-text-tertiary transition-colors duration-200 hover:text-primary focus-visible:outline-2 focus-visible:outline-primary/50"
      >
        回复
      </button>
    </div>
  );
}

function ReplyItem({ reply }: { reply: NoteReply }) {
  return (
    <div className="flex gap-3">
      <Avatar src={reply.author.avatar} name={reply.author.name} size="sm" />
      <div className="min-w-0 flex-1">
        <div className="mb-0.5 flex items-center gap-2">
          <span className="text-small font-semibold text-text-primary">
            {reply.author.name}
          </span>
          <span className="text-caption text-text-tertiary">
            {formatTime(reply.createdAt)}
          </span>
        </div>
        <p className="mb-1 text-small leading-relaxed text-text-primary">
          {reply.content}
        </p>
        <CommentControls likes={reply.likes} />
      </div>
    </div>
  );
}

interface RepliesProps {
  comment: NoteComment;
  expanded: boolean;
  onToggle: () => void;
}

function CommentReplies({ comment, expanded, onToggle }: RepliesProps) {
  // 超过 2 条回复默认折叠：长评论区里折叠能保持单屏信息密度，展开状态提升到父级以便跨渲染保留。
  const hasMany = comment.replies.length > 2;
  const visibleReplies =
    hasMany && !expanded ? comment.replies.slice(0, 2) : comment.replies;
  return (
    <div className="ml-12 mt-3 border-l-2 border-border pl-4">
      <div className="space-y-3">
        {visibleReplies.map((reply) => (
          <ReplyItem key={reply.id} reply={reply} />
        ))}
      </div>
      {hasMany && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-2 flex items-center gap-1 rounded-sm text-caption font-medium text-primary transition-colors duration-200 hover:text-primary-dark focus-visible:outline-2 focus-visible:outline-primary/50"
          aria-expanded={expanded}
        >
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
          {expanded ? "收起回复" : `查看全部 ${comment.replies.length} 条回复`}
        </button>
      )}
    </div>
  );
}

function CommentItem({ comment, expanded, onToggle }: RepliesProps) {
  return (
    <div>
      <div className="flex gap-3">
        <Avatar src={comment.author.avatar} name={comment.author.name} />
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex items-center gap-2">
            <span className="text-small font-semibold text-text-primary">
              {comment.author.name}
            </span>
            <span className="text-caption text-text-tertiary">
              {formatTime(comment.createdAt)}
            </span>
          </div>
          <p className="mb-2 text-small leading-relaxed text-text-primary">
            {comment.content}
          </p>
          <CommentControls likes={comment.likes} />
        </div>
      </div>
      {comment.replies.length > 0 && (
        <CommentReplies
          comment={comment}
          expanded={expanded}
          onToggle={onToggle}
        />
      )}
    </div>
  );
}

/** 评论输入框为纯展示占位（发布按钮禁用）：评论提交接口尚未开放。 */
function CommentComposer({
  authorName,
  avatar,
}: {
  authorName: string;
  avatar: string;
}) {
  return (
    <div className="mt-6 flex items-center gap-3 rounded-xl border border-border bg-neutral px-5 py-3.5 transition-all duration-200 focus-within:border-primary/30 focus-within:shadow-sm">
      <Avatar src={avatar} name={authorName} size="sm" />
      <span className="flex-1 select-none text-small text-text-tertiary">
        写下你的评论...
      </span>
      <button
        type="button"
        disabled
        className="text-small font-medium text-text-tertiary transition-colors duration-200 disabled:cursor-not-allowed disabled:text-gray-300"
      >
        发布
      </button>
    </div>
  );
}

interface NoteCommentsProps {
  comments: NoteComment[];
  expandedReplies: Set<number>;
  authorName: string;
  avatar: string;
  onToggleReplies: (commentId: number) => void;
}

export function NoteComments({
  comments,
  expandedReplies,
  authorName,
  avatar,
  onToggleReplies,
}: NoteCommentsProps) {
  return (
    <section className="mb-10">
      <h2 className="mb-6 flex items-center gap-2 text-body font-bold text-text-primary">
        <MessageCircle
          className="h-5 w-5 text-text-tertiary"
          aria-hidden="true"
        />
        评论{" "}
        <span className="text-small font-normal text-text-tertiary">
          ({comments.length})
        </span>
      </h2>
      {comments.length === 0 ? (
        <div className="py-12 text-center text-small text-text-tertiary">
          <MessageCircle className="mx-auto mb-3 h-8 w-8" aria-hidden="true" />
          <p>还没有评论，快来抢沙发吧～</p>
        </div>
      ) : (
        <div className="space-y-6">
          {comments.map((comment) => (
            <CommentItem
              key={comment.id}
              comment={comment}
              expanded={expandedReplies.has(comment.id)}
              onToggle={() => onToggleReplies(comment.id)}
            />
          ))}
        </div>
      )}
      <CommentComposer authorName={authorName} avatar={avatar} />
    </section>
  );
}
