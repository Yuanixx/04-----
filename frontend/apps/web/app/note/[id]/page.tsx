/**
 * @file page.tsx
 * @brief 笔记详情页面入口：路由参数解析与服务端取数。
 * @description 从动态段取出笔记 ID 并调用 loader 获取初始数据后交给 note-page-view 渲染；404 分支渲染 not-found。
 */
"use client";

import { useParams } from "next/navigation";
import { useAuth } from "@/hooks/useAuth";
import { NotePageView } from "./note-page-view";
import { useNoteDisplay } from "./use-note-display";
import { useNoteInteractions } from "./use-note-interactions";
import { useNoteLoader } from "./use-note-loader";
import { useNoteNavigation } from "./use-note-navigation";

/** 详情页只组装 route、认证和局部状态；数据契约与展示职责留在同目录模块。 */
export default function NoteDetailPage() {
  const { id } = useParams<{ id: string }>();
  const noteId = Number(id);
  const { isAuthenticated } = useAuth();
  const load = useNoteLoader(noteId);
  const interaction = useNoteInteractions(
    noteId,
    load.note.author.id,
    load.likeCount,
    isAuthenticated,
    load.setLikeCount,
  );
  const display = useNoteDisplay(noteId, load.note.images.length);
  const navigation = useNoteNavigation();

  return (
    <NotePageView
      load={load}
      interaction={interaction}
      display={display}
      navigation={navigation}
    />
  );
}
