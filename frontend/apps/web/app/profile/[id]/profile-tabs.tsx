/**
 * @file profile-tabs.tsx
 * @brief 主页标签页组件：笔记/喜欢等维度的切换栏。
 * @description 受控组件，选中值由父级 state 驱动；切换时滚动复位到顶部。
 */
/** 主页页签与内容面板：tabIndex 轮换（roving tabindex）配合 useProfileTabs 的键盘导航。 */
import { AlertCircle } from "lucide-react";
import type { KeyboardEvent } from "react";
import { EmptyState } from "./profile-states";
import { NoteGrid } from "./profile-note-grid";
import { PROFILE_TABS } from "./profile-model";
import type { ProfileNote, ProfileTab, ProfileTabKey } from "./types";

interface ProfileTabsProps {
  activeTab: ProfileTabKey;
  notesCount: number;
  onChange: (tab: ProfileTabKey) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void;
}

export function ProfileTabs({
  activeTab,
  notesCount,
  onChange,
  onKeyDown,
}: ProfileTabsProps) {
  return (
    <div
      className="mb-6 flex items-center gap-1 overflow-x-auto border-b border-border"
      role="tablist"
      aria-label="个人内容分类"
    >
      {PROFILE_TABS.map((tab, index) => (
        <button
          key={tab.key}
          id={`profile-tab-${tab.key}`}
          type="button"
          onClick={() => onChange(tab.key)}
          onKeyDown={(event) => onKeyDown(event, index)}
          role="tab"
          aria-selected={activeTab === tab.key}
          aria-controls="profile-content-panel"
          tabIndex={activeTab === tab.key ? 0 : -1}
          className={`relative px-1 pb-3 text-sm font-medium transition-colors duration-200 ${activeTab === tab.key ? "text-text-primary" : "text-text-tertiary hover:text-text-secondary"}`}
        >
          {tab.label}
          {tab.key === "notes" && notesCount > 0 && (
            <span className="ml-1.5 text-xs tabular-nums text-text-tertiary">
              {notesCount}
            </span>
          )}
          {activeTab === tab.key && (
            <span className="absolute bottom-0 left-1/2 h-0.5 w-8 -translate-x-1/2 rounded-full bg-primary" />
          )}
        </button>
      ))}
    </div>
  );
}

function UnavailableTab({ tab }: { tab: ProfileTab }) {
  return (
    <div
      className="flex flex-col items-center justify-center py-20 text-center"
      role="status"
    >
      <div
        className="mb-4 flex size-14 items-center justify-center rounded-full bg-gray-100 text-text-tertiary"
        aria-hidden="true"
      >
        <AlertCircle className="size-6" />
      </div>
      <p className="text-sm text-text-secondary">
        暂时无法查看{tab.label}的笔记
      </p>
      <p className="mt-1 text-xs text-text-tertiary">
        该内容目前不可用，请稍后再试。
      </p>
    </div>
  );
}

function NotesLoading() {
  return (
    <div
      className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4"
      aria-label="正在加载用户笔记"
    >
      {Array.from({ length: 4 }, (_, index) => (
        <div
          key={index}
          className="aspect-[4/5] animate-pulse rounded-lg bg-gray-100"
        />
      ))}
    </div>
  );
}

interface ProfileContentProps {
  activeTab: ProfileTabKey;
  currentTab: ProfileTab;
  notes: ProfileNote[];
  notesLoading: boolean;
  notesError: string;
}

export function ProfileContent({
  activeTab,
  currentTab,
  notes,
  notesLoading,
  notesError,
}: ProfileContentProps) {
  let content =
    notes.length === 0 ? (
      <EmptyState tab={currentTab} />
    ) : (
      <NoteGrid notes={notes} />
    );
  if (notesLoading && activeTab === "notes") content = <NotesLoading />;
  if (activeTab !== "notes") content = <UnavailableTab tab={currentTab} />;
  return (
    <div
      id="profile-content-panel"
      role="tabpanel"
      aria-labelledby={`profile-tab-${activeTab}`}
      tabIndex={0}
    >
      {notesError && activeTab === "notes" && (
        <div
          className="mb-4 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
          role="status"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>{notesError}，请稍后重试。</span>
        </div>
      )}
      {content}
    </div>
  );
}
