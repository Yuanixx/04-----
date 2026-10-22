/**
 * @file use-profile-data.ts
 * @brief 主页数据 hook：资料与笔记列表的分页加载。
 * @description 按标签维度懒加载对应笔记分页；切换标签缓存已加载数据避免重复请求。
 */
import { useCallback, useEffect, useReducer } from "react";
import { mapProfile, mapProfileNote } from "./profile-model";
import {
  INITIAL_PROFILE_STATE,
  profileLoadReducer,
  type ProfileLoadAction,
} from "./profile-state";
import type { UpdateProfile } from "./types";

async function loadProfileRoute(
  routeUserId: number,
  dispatch: React.Dispatch<ProfileLoadAction>,
  isCancelled: () => boolean,
) {
  const validRoute = Number.isFinite(routeUserId) && routeUserId > 0;
  dispatch({ type: "reset", validRoute });
  if (!validRoute) return;
  try {
    const [{ authService }, { noteService }] = await Promise.all([
      import("@/services/auth"),
      import("@/services/notes"),
    ]);
    const profile = await authService.getProfile(routeUserId);
    if (isCancelled()) return;
    dispatch({
      type: "profile-loaded",
      profile: mapProfile(profile, routeUserId),
    });
    try {
      const notes = await noteService.getUserNotes(routeUserId);
      if (!isCancelled())
        dispatch({
          type: "notes-loaded",
          notes: notes.items.map(mapProfileNote),
        });
    } catch {
      if (!isCancelled())
        dispatch({ type: "notes-failed", message: "笔记列表暂时不可用" });
    }
  } catch (error) {
    if (!isCancelled()) {
      dispatch({
        type: "profile-failed",
        message: error instanceof Error ? error.message : "资料加载失败",
      });
    }
  }
}

/** 资料和笔记共享 route 生命周期，但笔记失败只影响内容区。 */
export function useProfileData(routeUserId: number) {
  const [state, dispatch] = useReducer(
    profileLoadReducer,
    INITIAL_PROFILE_STATE,
  );
  useEffect(() => {
    let cancelled = false;
    void loadProfileRoute(routeUserId, dispatch, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [routeUserId]);

  const updateProfile: UpdateProfile = useCallback((update) => {
    dispatch({ type: "profile-updated", update });
  }, []);
  return { ...state, updateProfile };
}
