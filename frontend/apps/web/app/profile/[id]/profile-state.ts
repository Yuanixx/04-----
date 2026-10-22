/**
 * @file profile-state.ts
 * @brief 主页状态管理：标签选中态与编辑态的集中维护。
 * @description 派生当前标签对应的笔记查询参数；编辑态切换时保留原数据快照用于取消恢复。
 */
/**
 * 个人主页加载状态机：资料与笔记列表是两条独立请求，分别持有 loading/error，
 * 避免一路失败拖垮整页。reducer 纯函数便于离线路由竞态测试。
 */
import type { ProfileNote, UserProfile } from "./types";

/** 主页聚合状态；apiError 与 notesError 分开，资料失败仍可展示空笔记区。 */
export interface ProfileLoadState {
  profile: UserProfile | null;
  notes: ProfileNote[];
  loading: boolean;
  notesLoading: boolean;
  apiError: string;
  notesError: string;
}

/** 主页加载动作集；profile-updated 用函数式更新支持编辑资料后的局部合并。 */
export type ProfileLoadAction =
  | { type: "reset"; validRoute: boolean }
  | { type: "profile-loaded"; profile: UserProfile }
  | { type: "notes-loaded"; notes: ProfileNote[] }
  | { type: "notes-failed"; message: string }
  | { type: "profile-failed"; message: string }
  | {
      type: "profile-updated";
      update: (current: UserProfile | null) => UserProfile | null;
    };

export const INITIAL_PROFILE_STATE: ProfileLoadState = {
  profile: null,
  notes: [],
  loading: true,
  notesLoading: false,
  apiError: "",
  notesError: "",
};

export function profileLoadReducer(
  state: ProfileLoadState,
  action: ProfileLoadAction,
): ProfileLoadState {
  switch (action.type) {
    case "reset":
      return {
        ...INITIAL_PROFILE_STATE,
        loading: action.validRoute,
        notesLoading: action.validRoute,
      };
    case "profile-loaded":
      return { ...state, profile: action.profile, loading: false };
    case "notes-loaded":
      return { ...state, notes: action.notes, notesLoading: false };
    case "notes-failed":
      return {
        ...state,
        notes: [],
        notesLoading: false,
        notesError: action.message,
      };
    case "profile-failed":
      return {
        ...state,
        loading: false,
        notesLoading: false,
        apiError: action.message,
      };
    case "profile-updated":
      return { ...state, profile: action.update(state.profile) };
  }
}
