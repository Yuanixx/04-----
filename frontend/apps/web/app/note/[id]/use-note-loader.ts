/**
 * @file use-note-loader.ts
 * @brief 数据加载 hook：笔记详情+评论+推荐的并行获取与错误归一。
 * @description 并行请求三个数据源并统一 loading/error 状态；任一非关键源失败降级为空数据不阻塞主内容。
 */
import {
  useCallback,
  useEffect,
  useReducer,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { UserProfile } from "@/services/auth";
import type { Comment as ServiceComment } from "@/services/social";
import { mapComment, mapProfileAuthor, mapServiceNote } from "./note-model";
import {
  createNoteLoadState,
  noteLoadReducer,
  type NoteLoadAction,
} from "./note-state";

async function loadReplies(
  rootComments: ServiceComment[],
): Promise<ServiceComment[][]> {
  const { socialService } = await import("@/services/social");
  return Promise.all(
    rootComments.map(async (root) => {
      try {
        return await socialService.getReplies(root.id);
      } catch {
        return [];
      }
    }),
  );
}

async function loadSupplemental(noteId: number, userId: number) {
  const [{ authService }, { socialService }] = await Promise.all([
    import("@/services/auth"),
    import("@/services/social"),
  ]);
  return Promise.allSettled([
    authService.getProfile(userId),
    socialService.getLikeCount(noteId),
    socialService.getComments(noteId),
  ]);
}

async function applySupplemental(
  results: Awaited<ReturnType<typeof loadSupplemental>>,
  dispatch: Dispatch<NoteLoadAction>,
  isCancelled: () => boolean,
) {
  const [profileResult, likeResult, commentResult] = results;
  if (isCancelled()) return;
  dispatch({
    type: "supplemental-loaded",
    author:
      profileResult.status === "fulfilled"
        ? mapProfileAuthor(profileResult.value as UserProfile)
        : undefined,
    likeCount:
      likeResult.status === "fulfilled" ? likeResult.value.count : undefined,
  });
  if (commentResult.status !== "fulfilled") return;

  const roots = commentResult.value.filter((comment) => !comment.parentId);
  const replies = await loadReplies(roots);
  if (!isCancelled()) {
    dispatch({
      type: "comments-loaded",
      comments: roots.map((root, index) => mapComment(root, replies[index])),
    });
  }
}

async function loadNoteRoute(
  noteId: number,
  dispatch: Dispatch<NoteLoadAction>,
  isCancelled: () => boolean,
) {
  dispatch({ type: "reset", noteId });
  if (!Number.isFinite(noteId) || noteId <= 0) return;
  try {
    const { noteService } = await import("@/services/notes");
    const noteData = await noteService.getNote(noteId);
    if (isCancelled()) return;
    dispatch({ type: "main-loaded", note: mapServiceNote(noteData) });
    const supplemental = await loadSupplemental(noteId, noteData.userId);
    await applySupplemental(supplemental, dispatch, isCancelled);
  } catch (error) {
    if (!isCancelled()) {
      dispatch({
        type: "failed",
        message: error instanceof Error ? error.message : "笔记加载失败",
      });
    }
  } finally {
    if (!isCancelled()) dispatch({ type: "finished" });
  }
}

/** 详情读取按 route id 隔离；主正文成功后，作者、点赞和评论各自容错。 */
export function useNoteLoader(noteId: number) {
  const [state, dispatch] = useReducer(
    noteLoadReducer,
    noteId,
    createNoteLoadState,
  );
  useEffect(() => {
    let cancelled = false;
    void loadNoteRoute(noteId, dispatch, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [noteId]);

  const setLikeCount: Dispatch<SetStateAction<number>> = useCallback(
    (next) => {
      const likeCount =
        typeof next === "function" ? next(state.likeCount) : next;
      dispatch({ type: "like-count-changed", likeCount });
    },
    [state.likeCount],
  );
  return { ...state, setLikeCount };
}
