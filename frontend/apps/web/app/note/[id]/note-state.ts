/**
 * @file note-state.ts
 * @brief 笔记互动状态管理：点赞/收藏/关注的本地状态机与乐观更新。
 * @description 维护互动布尔态与计数的联动推导；乐观更新失败时回滚并提示，保证 UI 与服务端最终一致。
 */
/**
 * 笔记详情页加载状态机：主数据、作者/点赞补充数据与评论分三路异步到达，
 * 用 reducer 合并，避免多个 setState 交错造成旧响应覆盖新响应。
 * 初始 note 为离线占位（createOfflineNote），真实数据到达后整体替换。
 */
import type { NoteAuthor, NoteComment, NoteDetail } from "./types";
import { createOfflineNote } from "./note-model";

/** 详情页聚合状态；contentAvailable=false 时 UI 展示离线占位而非报错页。 */
export interface NoteLoadState {
  note: NoteDetail;
  comments: NoteComment[];
  apiError: string;
  loading: boolean;
  contentAvailable: boolean;
  likeCount: number;
}

/** 详情页加载动作集；main-loaded 把 likeCount 归零，等待补充请求回填真实值。 */
export type NoteLoadAction =
  | { type: "reset"; noteId: number }
  | { type: "main-loaded"; note: NoteDetail }
  | { type: "supplemental-loaded"; author?: NoteAuthor; likeCount?: number }
  | { type: "comments-loaded"; comments: NoteComment[] }
  | { type: "like-count-changed"; likeCount: number }
  | { type: "failed"; message: string }
  | { type: "finished" };

export function createNoteLoadState(noteId: number): NoteLoadState {
  const note = createOfflineNote(noteId);
  return {
    note,
    comments: [],
    apiError: "",
    loading: false,
    contentAvailable: false,
    likeCount: note.likeCount,
  };
}

export function noteLoadReducer(
  state: NoteLoadState,
  action: NoteLoadAction,
): NoteLoadState {
  switch (action.type) {
    case "reset": {
      const next = createNoteLoadState(action.noteId);
      return {
        ...next,
        loading: Number.isFinite(action.noteId) && action.noteId > 0,
      };
    }
    case "main-loaded":
      return {
        ...state,
        note: action.note,
        likeCount: 0,
        contentAvailable: true,
      };
    case "supplemental-loaded":
      return {
        ...state,
        note: action.author
          ? { ...state.note, author: action.author }
          : state.note,
        likeCount: action.likeCount ?? state.likeCount,
      };
    case "comments-loaded":
      return { ...state, comments: action.comments };
    case "like-count-changed":
      return { ...state, likeCount: action.likeCount };
    case "failed":
      return { ...state, apiError: action.message, contentAvailable: false };
    case "finished":
      return { ...state, loading: false };
  }
}
