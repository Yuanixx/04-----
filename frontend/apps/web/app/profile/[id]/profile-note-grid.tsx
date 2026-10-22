/**
 * @file profile-note-grid.tsx
 * @brief 主页笔记网格组件：瀑布流卡片与加载更多。
 * @description props 为分页笔记数据；触底触发加载更多，空态区分"暂无笔记"与"加载失败重试"。
 */
/** 主页笔记瀑布卡片：无封面时用标题色相生成渐变占位，≥5000 赞打"热门"标。 */
import Link from "next/link";
import { formatCount } from "./profile-model";
import type { ProfileNote } from "./types";

function NoteCover({ note, hue }: { note: ProfileNote; hue: number }) {
  return (
    <div className="relative aspect-[4/5] overflow-hidden rounded-lg bg-gray-100">
      <div
        role="img"
        aria-label={`${note.title} 暂无封面`}
        className="absolute inset-0 flex items-center justify-center text-4xl text-white/90 transition-transform duration-300 group-hover:scale-105"
        style={{
          background: `linear-gradient(145deg, hsl(${hue} 55% 64%), hsl(${(hue + 45) % 360} 58% 48%))`,
        }}
      >
        {note.title.trim().charAt(0) || "记"}
      </div>
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/30 via-transparent to-transparent" />
      <span className="absolute left-2 top-2 rounded-full bg-white/90 px-2.5 py-1 text-xs font-medium text-gray-700 shadow-sm backdrop-blur-sm">
        {note.category}
      </span>
      {note.likes >= 5000 && (
        <span className="absolute right-2 top-2 rounded-full bg-accent/80 px-2 py-0.5 text-[10px] font-bold text-white shadow-sm backdrop-blur-sm">
          热门
        </span>
      )}
    </div>
  );
}

function NoteSummary({ note, hue }: { note: ProfileNote; hue: number }) {
  return (
    <div className="px-1 pb-1 pt-3">
      <h3 className="mb-2.5 line-clamp-2 text-sm font-medium leading-snug text-text-primary transition-colors duration-200 group-hover:text-primary">
        {note.title}
      </h3>
      <div className="flex items-center justify-between text-xs text-text-secondary">
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          <span
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-bold text-white"
            style={{ backgroundColor: `hsl(${hue}, 55%, 55%)` }}
          >
            {note.title[0]}
          </span>
          <span className="truncate">{note.category}</span>
        </span>
        <span className="ml-2 shrink-0 tabular-nums">
          <span className="text-accent">♥</span> {formatCount(note.likes)}
        </span>
      </div>
    </div>
  );
}

function NoteCard({ note }: { note: ProfileNote }) {
  const hue = (note.id * 37 + 180) % 360;
  return (
    <Link
      href={`/note/${note.id}`}
      className="group block overflow-hidden rounded-lg border border-border bg-surface transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md"
    >
      <NoteCover note={note} hue={hue} />
      <NoteSummary note={note} hue={hue} />
    </Link>
  );
}

export function NoteGrid({ notes }: { notes: ProfileNote[] }) {
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
      {notes.map((note) => (
        <NoteCard key={note.id} note={note} />
      ))}
    </div>
  );
}
