/**
 * @file profile-page-view.tsx
 * @brief 个人主页视图编排组件：头部/标签页/网格的组合。
 * @description 接收数据 hook 的结果并分发；编辑模式与浏览模式互斥切换。
 */
/**
 * 个人主页纯展示视图：按加载状态渲染骨架屏/错误态/空态/正常内容。
 * 状态全部来自四个 hook（数据/关注/编辑/页签），组件自身无副作用。
 */
import { ProfileHeader } from "./profile-header";
import { ErrorState, MissingProfile, ProfileSkeleton } from "./profile-states";
import { ProfileContent, ProfileTabs } from "./profile-tabs";
import type { useProfileData } from "./use-profile-data";
import type { useProfileEditor } from "./use-profile-editor";
import type { useProfileFollow } from "./use-profile-follow";
import type { useProfileTabs } from "./use-profile-tabs";

interface ProfilePageViewProps {
  viewerId: number | null;
  data: ReturnType<typeof useProfileData>;
  follow: ReturnType<typeof useProfileFollow>;
  editor: ReturnType<typeof useProfileEditor>;
  tabs: ReturnType<typeof useProfileTabs>;
}

export function ProfilePageView({
  viewerId,
  data,
  follow,
  editor,
  tabs,
}: ProfilePageViewProps) {
  if (data.loading) return <ProfileSkeleton />;
  if (!data.profile && data.apiError) {
    return (
      <ErrorState
        message={`用户资料暂时无法加载：${data.apiError}`}
        onRetry={() => window.location.reload()}
      />
    );
  }
  if (!data.profile) return <MissingProfile />;

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-12 pt-5 sm:px-6 sm:pt-8 lg:px-8">
      {data.apiError && (
        <div
          className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800"
          role="status"
        >
          用户资料接口不可用（{data.apiError}），没有使用示例数据冒充该用户
        </div>
      )}
      <ProfileHeader
        profile={data.profile}
        viewerId={viewerId}
        following={follow.following}
        followPending={follow.pending}
        followError={follow.error}
        onToggleFollow={follow.toggleFollow}
        editing={editor.editing}
        draft={editor.draft}
        profileSaving={editor.saving}
        profileSaveError={editor.error}
        onStartEditing={editor.startEditing}
        onCancelEditing={editor.cancelEditing}
        onDraftChange={editor.updateDraft}
        onSaveProfile={editor.saveProfile}
      />
      <ProfileTabs
        activeTab={tabs.activeTab}
        notesCount={data.notes.length}
        onChange={tabs.setActiveTab}
        onKeyDown={tabs.selectAdjacentTab}
      />
      <ProfileContent
        activeTab={tabs.activeTab}
        currentTab={tabs.currentTab}
        notes={tabs.currentNotes}
        notesLoading={data.notesLoading}
        notesError={data.notesError}
      />
    </div>
  );
}
