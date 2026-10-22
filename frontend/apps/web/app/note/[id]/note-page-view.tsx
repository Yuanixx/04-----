/**
 * @file note-page-view.tsx
 * @brief 笔记详情页视图编排组件：组合正文/媒体/互动/推荐各子组件。
 * @description 接收 loader 数据并分发到子组件；状态要点：加载骨架、错误态与正常态三分支互斥渲染。
 */
/**
 * 笔记详情页的纯展示视图：接收四个 hook 的返回值（加载/交互/展示/导航），
 * 自身不持有状态，便于对离线占位与错误横幅做独立快照测试。
 */
import { ArrowLeft } from "lucide-react";
import { NoteActions, NoteAuthorCard, NoteContent } from "./note-content";
import { NoteComments } from "./note-comments";
import { NoteMedia } from "./note-media";
import { RELATED_NOTES } from "./note-model";
import { RelatedNotes } from "./related-notes";
import type { useNoteDisplay } from "./use-note-display";
import type { useNoteInteractions } from "./use-note-interactions";
import type { useNoteLoader } from "./use-note-loader";
import type { useNoteNavigation } from "./use-note-navigation";

interface NotePageViewProps {
  load: ReturnType<typeof useNoteLoader>;
  interaction: ReturnType<typeof useNoteInteractions>;
  display: ReturnType<typeof useNoteDisplay>;
  navigation: ReturnType<typeof useNoteNavigation>;
}

export function NotePageView({
  load,
  interaction,
  display,
  navigation,
}: NotePageViewProps) {
  const interactionDisabled =
    !load.contentAvailable || interaction.pending || load.loading;
  return (
    <main className="mx-auto max-w-[640px] px-4 py-6 sm:px-6 lg:px-0">
      <button
        type="button"
        onClick={navigation.goBack}
        className="group mb-5 inline-flex items-center gap-1.5 text-small text-text-tertiary transition-colors duration-200 hover:text-text-secondary"
      >
        <ArrowLeft
          className="h-4 w-4 transition-transform duration-200 group-hover:-translate-x-0.5"
          aria-hidden="true"
        />
        <span>返回上一页</span>
      </button>
      {load.apiError && (
        <div
          role="alert"
          className="mb-5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          内容服务暂时不可用（{load.apiError}
          ）。当前仅显示与该路由对应的离线占位，不会用其他笔记冒充。
        </div>
      )}
      {interaction.error && (
        <div
          role="status"
          className="mb-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          操作未保存：{interaction.error}
        </div>
      )}
      <NoteMedia
        images={load.note.images}
        currentIndex={display.currentImageIndex}
        onSelect={display.setCurrentImageIndex}
        onPrevious={display.previousImage}
        onNext={display.nextImage}
      />
      <NoteContent
        note={load.note}
        followed={interaction.followed}
        disabled={interactionDisabled}
        onToggleFollow={interaction.toggleFollow}
      />
      <NoteActions
        liked={interaction.liked}
        likeCount={load.likeCount}
        commentCount={load.comments.length}
        disabled={interactionDisabled}
        onToggleLike={interaction.toggleLike}
      />
      <NoteAuthorCard
        note={load.note}
        followed={interaction.followed}
        disabled={interactionDisabled}
        onToggleFollow={interaction.toggleFollow}
      />
      <NoteComments
        comments={load.comments}
        expandedReplies={display.expandedReplies}
        authorName={load.note.author.name}
        avatar={load.note.author.avatar}
        onToggleReplies={display.toggleReplies}
      />
      <hr className="mb-8 border-border" />
      <RelatedNotes
        notes={RELATED_NOTES}
        detailContext={navigation.detailContext}
      />
      <div className="select-none pb-8 text-center text-caption text-text-tertiary">
        — 已经到底啦 —
      </div>
    </main>
  );
}
