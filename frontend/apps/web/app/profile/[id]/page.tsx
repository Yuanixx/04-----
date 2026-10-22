/**
 * @file page.tsx
 * @brief 个人主页入口：路由参数解析与数据加载编排。
 * @description 解析用户 ID 并经 use-profile-data 拉取资料与笔记后交给 profile-page-view；用户不存在渲染 404 态。
 */
"use client";

import { useRef } from "react";
import { useParams } from "next/navigation";
import { useAuth } from "@/hooks/useAuth";
import { ProfilePageView } from "./profile-page-view";
import { useProfileData } from "./use-profile-data";
import { useProfileEditor } from "./use-profile-editor";
import { useProfileFollow } from "./use-profile-follow";
import { useProfileTabs } from "./use-profile-tabs";

/** 个人页只组装 route、认证和局部 hooks，避免页面组件同时承担网络与展示职责。 */
export default function ProfilePage() {
  const { id } = useParams<{ id: string }>();
  const routeUserId = Number(id);
  const safeRouteUserId =
    Number.isFinite(routeUserId) && routeUserId > 0 ? routeUserId : 0;
  const { user: viewer, isAuthenticated } = useAuth();
  const storedViewerId = Number(viewer?.id);
  const viewerId =
    isAuthenticated && Number.isFinite(storedViewerId) && storedViewerId > 0
      ? storedViewerId
      : null;
  const latestRouteId = useRef(safeRouteUserId);
  latestRouteId.current = safeRouteUserId;

  const data = useProfileData(routeUserId);
  const follow = useProfileFollow(
    safeRouteUserId,
    viewerId,
    latestRouteId,
    data.updateProfile,
  );
  const editor = useProfileEditor(
    safeRouteUserId,
    viewerId,
    data.profile,
    latestRouteId,
    data.updateProfile,
  );
  const tabs = useProfileTabs(safeRouteUserId, data.notes);

  return (
    <ProfilePageView
      viewerId={viewerId}
      data={data}
      follow={follow}
      editor={editor}
      tabs={tabs}
    />
  );
}
