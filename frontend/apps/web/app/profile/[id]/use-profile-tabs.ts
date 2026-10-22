/**
 * @file use-profile-tabs.ts
 * @brief 标签页 hook：选中标签状态与切换副作用。
 * @description 维护选中索引并在切换时触发对应数据的按需加载与滚动复位。
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import { PROFILE_TABS } from "./profile-model";
import type { ProfileNote, ProfileTabKey } from "./types";

/**
 * 主页 Tab 状态：切换用户时重置回 notes 页签；方向键/Home/End 循环移动焦点，
 * 实现 WAI-ARIA tabs 键盘导航（roving tabindex 语义）。
 */
export function useProfileTabs(routeUserId: number, notes: ProfileNote[]) {
  const [activeTab, setActiveTab] = useState<ProfileTabKey>("notes");
  useEffect(() => setActiveTab("notes"), [routeUserId]);
  const selectAdjacentTab = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight")
        nextIndex = (index + 1) % PROFILE_TABS.length;
      if (event.key === "ArrowLeft")
        nextIndex = (index - 1 + PROFILE_TABS.length) % PROFILE_TABS.length;
      if (event.key === "Home") nextIndex = 0;
      if (event.key === "End") nextIndex = PROFILE_TABS.length - 1;
      if (nextIndex === null) return;
      event.preventDefault();
      const nextTab = PROFILE_TABS[nextIndex].key;
      setActiveTab(nextTab);
      document.getElementById(`profile-tab-${nextTab}`)?.focus();
    },
    [],
  );
  const currentTab =
    PROFILE_TABS.find((tab) => tab.key === activeTab) ?? PROFILE_TABS[0];
  return {
    activeTab,
    setActiveTab,
    selectAdjacentTab,
    currentTab,
    currentNotes: activeTab === "notes" ? notes : [],
  };
}
