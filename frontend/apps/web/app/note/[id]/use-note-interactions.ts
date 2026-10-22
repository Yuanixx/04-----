/**
 * @file use-note-interactions.ts
 * @brief 互动 hook：点赞/收藏/关注 toggle 与评论提交的请求编排。
 * @description 封装对 social/notes 服务的调用与乐观更新回滚；未登录时引导跳转登录页而非静默失败。
 */
/**
 * 详情页点赞/关注交互 hook。
 *
 * 两个关键不变量：
 * - 乐观更新 + 失败回滚：先翻转本地状态再发请求，失败时恢复旧值；
 * - 旧路由响应隔离：所有异步回写前经 isCurrent() 校验，快速切换笔记时
 *   迟到的响应不得覆盖新笔记的状态（routeId 快照 vs latestNoteId ref）。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useRouter } from "next/navigation";

/** 单篇笔记的交互状态；routeId 记录状态归属的笔记，用于丢弃跨笔记的迟到写入。 */
interface InteractionState {
  routeId: number;
  liked: boolean;
  followed: boolean;
  pending: boolean;
  error: string;
}

interface InteractionContext {
  noteId: number;
  authorId: number;
  state: InteractionState;
  isAuthenticated: boolean;
  setState: Dispatch<SetStateAction<InteractionState>>;
  setLikeCount: Dispatch<SetStateAction<number>>;
  isCurrent: () => boolean;
  openLogin: () => void;
}

/**
 * 点赞乐观更新：本地先 +1/-1 并翻转 liked，服务端确认后以返回值校准；
 * 失败回滚到 previousLiked 与原计数。pending 期间忽略重复点击。
 */
async function persistLike(context: InteractionContext, likeCount: number) {
  if (!context.isAuthenticated) return context.openLogin();
  if (context.state.pending) return;
  const previousLiked = context.state.liked;
  context.setState({
    ...context.state,
    liked: !previousLiked,
    pending: true,
    error: "",
  });
  context.setLikeCount(Math.max(0, likeCount + (previousLiked ? -1 : 1)));
  try {
    const { socialService } = await import("@/services/social");
    const result = await socialService.toggleLike(context.noteId);
    if (!context.isCurrent()) return;
    context.setState((current) => ({ ...current, liked: result.liked }));
    context.setLikeCount(result.count);
  } catch (error) {
    if (!context.isCurrent()) return;
    context.setState((current) => ({
      ...current,
      liked: previousLiked,
      error: error instanceof Error ? error.message : "点赞失败，请重试",
    }));
    context.setLikeCount(likeCount);
  } finally {
    if (context.isCurrent())
      context.setState((current) => ({ ...current, pending: false }));
  }
}

/** 关注乐观更新，语义同 persistLike；未登录先跳登录页而非报错。 */
async function persistFollow(context: InteractionContext) {
  if (!context.isAuthenticated) return context.openLogin();
  if (context.state.pending) return;
  const previous = context.state.followed;
  context.setState({
    ...context.state,
    followed: !previous,
    pending: true,
    error: "",
  });
  try {
    const { socialService } = await import("@/services/social");
    await socialService.follow(context.authorId);
  } catch (error) {
    if (!context.isCurrent()) return;
    context.setState((current) => ({
      ...current,
      followed: previous,
      error: error instanceof Error ? error.message : "关注失败，请重试",
    }));
  } finally {
    if (context.isCurrent())
      context.setState((current) => ({ ...current, pending: false }));
  }
}

export function useNoteInteractions(
  noteId: number,
  authorId: number,
  likeCount: number,
  isAuthenticated: boolean,
  setLikeCount: Dispatch<SetStateAction<number>>,
) {
  const router = useRouter();
  // ref 保存最新笔记 ID：异步回调闭包里的 noteId 是旧快照，
  // isCurrent() 用它判断响应是否仍属于当前路由。
  const latestNoteId = useRef(noteId);
  latestNoteId.current = noteId;
  const [state, setState] = useState<InteractionState>({
    routeId: noteId,
    liked: false,
    followed: false,
    pending: false,
    error: "",
  });
  // 切换笔记时整体重置交互状态：liked/followed 是服务端会话态，
  // 不能把上一篇的点赞状态带到下一篇。
  useEffect(
    () =>
      setState({
        routeId: noteId,
        liked: false,
        followed: false,
        pending: false,
        error: "",
      }),
    [noteId],
  );
  const context = {
    noteId,
    authorId,
    state,
    isAuthenticated,
    setState,
    setLikeCount,
    isCurrent: () => latestNoteId.current === noteId,
    openLogin: () => router.push("/login"),
  };
  const toggleLike = useCallback(
    () => persistLike(context, likeCount),
    [context, likeCount],
  );
  const toggleFollow = useCallback(() => persistFollow(context), [context]);
  return { ...state, toggleLike, toggleFollow };
}
