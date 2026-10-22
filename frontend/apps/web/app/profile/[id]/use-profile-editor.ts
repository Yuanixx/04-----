/**
 * @file use-profile-editor.ts
 * @brief 资料编辑 hook：表单状态与提交编排。
 * @description 管理草稿字段、脏检查与提交；成功后失效资料缓存触发刷新。
 */
/**
 * 资料编辑 hook：编辑态/草稿/保存流程。仅本人可保存；成功后同时更新页面
 * profile 与 localStorage 的登录快照（广播 moment:auth-changed 让头部昵称同步）。
 * 所有异步回写前经 latestRouteId 校验，切换用户后迟到的保存结果直接丢弃。
 */
import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { EMPTY_PROFILE_DRAFT } from "./profile-model";
import type { ProfileDraft, UpdateProfile, UserProfile } from "./types";

/** 编辑器状态：draft 是表单草稿，与 profile 分离，取消编辑即丢弃草稿。 */
interface EditorState {
  editing: boolean;
  draft: ProfileDraft;
  saving: boolean;
  error: string;
}

interface EditorContext {
  routeUserId: number;
  viewerId: number | null;
  profile: UserProfile | null;
  state: EditorState;
  latestRouteId: RefObject<number>;
  updateProfile: UpdateProfile;
  setState: React.Dispatch<React.SetStateAction<EditorState>>;
}

/** 把更新后的昵称/头像合并进 localStorage 登录快照并广播，保证头部导航即时反映新资料。 */
function syncViewerSnapshot(updated: Record<string, unknown>) {
  try {
    const stored = JSON.parse(localStorage.getItem("user") || "{}") as Record<
      string,
      unknown
    >;
    localStorage.setItem("user", JSON.stringify({ ...stored, ...updated }));
    window.dispatchEvent(new Event("moment:auth-changed"));
  } catch {
    // 页面资料已保存，本地损坏快照交给认证恢复逻辑处理。
  }
}

async function persistProfile(context: EditorContext) {
  const { profile, routeUserId, viewerId, state, latestRouteId } = context;
  if (
    !profile ||
    profile.id !== routeUserId ||
    viewerId !== profile.id ||
    !state.draft.nickname.trim() ||
    latestRouteId.current !== routeUserId
  )
    return;
  const draft = { ...state.draft };
  context.setState((current) => ({ ...current, saving: true, error: "" }));
  try {
    const { authService } = await import("@/services/auth");
    const updated = await authService.updateProfile({
      nickname: draft.nickname.trim(),
      bio: draft.bio.trim(),
      gender: draft.gender,
    });
    if (latestRouteId.current !== routeUserId) return;
    context.updateProfile((current) =>
      current?.id === routeUserId
        ? {
            ...current,
            nickname: updated.nickname || draft.nickname.trim(),
            bio: updated.bio ?? draft.bio.trim(),
            avatarUrl: updated.avatarUrl || current.avatarUrl,
            gender: (updated.gender as UserProfile["gender"]) || draft.gender,
          }
        : current,
    );
    if (latestRouteId.current !== routeUserId) return;
    syncViewerSnapshot(updated as unknown as Record<string, unknown>);
    context.setState((current) => ({ ...current, editing: false }));
  } catch (error) {
    if (latestRouteId.current === routeUserId) {
      context.setState((current) => ({
        ...current,
        error: error instanceof Error ? error.message : "资料保存失败",
      }));
    }
  } finally {
    if (latestRouteId.current === routeUserId)
      context.setState((current) => ({ ...current, saving: false }));
  }
}

export function useProfileEditor(
  routeUserId: number,
  viewerId: number | null,
  profile: UserProfile | null,
  latestRouteId: RefObject<number>,
  updateProfile: UpdateProfile,
) {
  const [state, setState] = useState<EditorState>({
    editing: false,
    draft: EMPTY_PROFILE_DRAFT,
    saving: false,
    error: "",
  });
  useEffect(
    () =>
      setState({
        editing: false,
        draft: EMPTY_PROFILE_DRAFT,
        saving: false,
        error: "",
      }),
    [routeUserId],
  );
  const startEditing = useCallback(() => {
    if (profile)
      setState({
        editing: true,
        draft: {
          nickname: profile.nickname,
          bio: profile.bio,
          gender: profile.gender,
        },
        saving: false,
        error: "",
      });
  }, [profile]);
  const cancelEditing = useCallback(
    () => setState((current) => ({ ...current, editing: false })),
    [],
  );
  const updateDraft = useCallback(
    (field: keyof ProfileDraft, value: string) => {
      setState((current) => ({
        ...current,
        draft: { ...current.draft, [field]: value },
      }));
    },
    [],
  );
  const context = {
    routeUserId,
    viewerId,
    profile,
    state,
    latestRouteId,
    updateProfile,
    setState,
  };
  const saveProfile = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      return persistProfile(context);
    },
    [context],
  );
  return { ...state, startEditing, cancelEditing, updateDraft, saveProfile };
}
