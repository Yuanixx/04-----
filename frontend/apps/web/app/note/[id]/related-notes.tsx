/**
 * @file related-notes.tsx
 * @brief 相关推荐组件：详情页底部的推荐笔记网格。
 * @description props 为推荐接口返回的笔记列表；空列表整块隐藏不打扰阅读动线。
 */
/** 详情页底部"相关笔记"推荐位：当前为静态演示数据（RELATED_NOTES），非个性化推荐结果。 */
import { BookOpen, Heart } from "lucide-react";
import { formatCount } from "./formatters";
import { Avatar } from "./note-primitives";
import type { RelatedNote } from "./types";

function RelatedNoteCard({
  note,
  detailContext,
}: {
  note: RelatedNote;
  detailContext: string;
}) {
  // detailContext 预留给"带来源上下文跳转详情页"，当前链接未接通先显式弃用。
  void detailContext;
  return (
    <article className="group block overflow-hidden rounded-xl border border-border bg-surface">
      <div className="aspect-[4/5] overflow-hidden bg-gray-100">
        <img
          src={note.cover}
          alt={note.title}
          className="h-full w-full object-cover transition-transform duration-500 ease-[cubic-bezier(0.65,0,0.35,1)] group-hover:scale-105"
          loading="lazy"
        />
      </div>
      <div className="p-3">
        <h4 className="mb-2 line-clamp-2 text-small font-medium leading-snug text-text-primary">
          {note.title}
        </h4>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <Avatar
              src={note.author.avatar}
              name={note.author.name}
              size="sm"
            />
            <span className="max-w-[80px] truncate text-caption text-text-tertiary">
              {note.author.name}
            </span>
          </div>
          <div className="flex items-center gap-1 text-caption text-text-tertiary">
            <Heart className="h-3 w-3" aria-hidden="true" />
            <span>{formatCount(note.likeCount)}</span>
          </div>
        </div>
      </div>
    </article>
  );
}

export function RelatedNotes({
  notes,
  detailContext,
}: {
  notes: RelatedNote[];
  detailContext: string;
}) {
  return (
    <section className="mb-10">
      <h2 className="mb-5 flex items-center gap-2 text-body font-bold text-text-primary">
        <BookOpen className="h-5 w-5 text-text-tertiary" aria-hidden="true" />
        相关推荐
      </h2>
      <div className="grid grid-cols-2 gap-4">
        {notes.map((note) => (
          <RelatedNoteCard
            key={note.id}
            note={note}
            detailContext={detailContext}
          />
        ))}
      </div>
    </section>
  );
}
