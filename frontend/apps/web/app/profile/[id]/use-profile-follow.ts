/**
 * @file use-profile-follow.ts
 * @brief 关注 hook：关注/取关 toggle 与粉丝数乐观更新。
 * @description 未登录引导登录；请求失败回滚计数与按钮态保证一致。
 */
/**
 * 主页关注交互：乐观翻转 + 失败回滚，粉丝数在服务端确认后本地增减。
 * 所有异步写入前用 latestRouteId 隔离旧路由响应——快速切换用户时，
 * 迟到的 follow 结果不得写进新用户的资料。
 */
import { useCallback, useEffect, useState, type RefObject } from "react";
import { socialService } from "@/services/social";
import type { UpdateProfile } from "./types";

interface FollowContext {
  routeUserId: number;
  viewerId: number | null;
  following: boolean;
  latestRouteId: RefObject<number>;
  updateProfile: UpdateProfile;
  setState: React.Dispatch<React.SetStateAction<FollowState>>;
}

/** 单个主页的关注状态；following 初始为 false，待关注列表请求回来后校准。 */
interface FollowState {
  following: boolean;
  pending: boolean;
  error: string;
}

/**
 * 关注乐观更新：先翻转 UI，成功后本地 ±1 粉丝数（不回源刷新）；
 * 失败回滚 following 并恢复 pending。自己关注自己、未登录直接短路。
 */
async function persistFollow(context: FollowContext) {
  if (!localStorage.getItem("token")) {
    return context.setState((state) => ({
      ...state,
      error: "请先登录后再关注",
    }));
  }
  if (!context.routeUserId || context.viewerId === context.routeUserId) return;
  const previous = context.following;
  context.setState({ following: !previous, pending: true, error: "" });
  try {
    await socialService.follow(context.routeUserId);
    if (context.latestRouteId.current !== context.routeUserId) return;
    context.updateProfile((profile) =>
      profile?.id === context.routeUserId
        ? {
            ...profile,
            stats: {
              ...profile.stats,
              followerCount: Math.max(
                0,
                profile.stats.followerCount + (previous ? -1 : 1),
              ),
            },
          }
        : profile,
    );
  } catch (error) {
    if (context.latestRouteId.current !== context.routeUserId) return;
    context.setState({
      following: previous,
      pending: false,
      error: error instanceof Error ? error.message : "关注操作失败",
    });
    return;
  }
  if (context.latestRouteId.current === context.routeUserId) {
    context.setState((state) => ({ ...state, pending: false }));
  }
}

export function useProfileFollow(
  routeUserId: number,
  viewerId: number | null,
  latestRouteId: RefObject<number>,
  updateProfile: UpdateProfile,
) {
  const [state, setState] = useState<FollowState>({
    following: false,
    pending: false,
    error: "",
  });
  useEffect(() => {
    // cancelled 标记：卸载或依赖变化后丢弃在途响应，防止旧用户的关注状态覆盖新用户。
    let cancelled = false;
    setState({ following: false, pending: false, error: "" });
    if (!viewerId || !routeUserId || viewerId === routeUserId) return;
    socialService
      .getFollowing(viewerId)
      .then((ids) => {
        if (!cancelled)
          setState((current) => ({
            ...current,
            following: ids.includes(routeUserId),
          }));
      })
      .catch(() => {
        if (!cancelled)
          setState((current) => ({ ...current, following: false }));
      });
    return () => {
      cancelled = true;
    };
  }, [routeUserId, viewerId]);
  const context = {
    routeUserId,
    viewerId,
    following: state.following,
    latestRouteId,
    updateProfile,
    setState,
  };
  const toggleFollow = useCallback(() => {
    if (!state.pending && latestRouteId.current === routeUserId)
      return persistFollow(context);
  }, [context, latestRouteId, routeUserId, state.pending]);
  return { ...state, toggleFollow };
}
