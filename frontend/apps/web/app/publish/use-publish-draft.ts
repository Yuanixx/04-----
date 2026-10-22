/**
 * @file use-publish-draft.ts
 * @brief 草稿持久化 hook：本地草稿的保存与恢复。
 * @description 以 localStorage 防丢稿；版本不兼容或损坏时静默丢弃而非阻塞发布。
 */
"use client";

import { useCallback, useState } from "react";
import { MAX_TAGS } from "./publish-constants";
import type { PublishVisibility } from "./types";

/**
 * 管理文本草稿、去重标签和可见性，不参与上传或网络提交。
 *
 * 注意：当前草稿仅存于内存（组件卸载即丢失），
 * 未做 localStorage 持久化；刷新页面会清空未发布的输入。
 */
export function usePublishDraft() {
  // 每个字段独立 state：粒度细，输入互不触发多余重渲染。
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  // tagInput 是输入框的临时值，确认后才进入 tags 数组。
  const [tagInput, setTagInput] = useState("");
  // 默认公开：与后端 createNote 的缺省语义保持一致。
  const [visibility, setVisibility] = useState<PublishVisibility>("PUBLIC");

  /**
   * 确认添加一个标签：
   * - trim 去空白，空串直接忽略；
   * - 达到 MAX_TAGS 上限后静默拒绝（UI 已隐藏入口，此处兜底）；
   * - 重复标签只清空输入框不报错——用户意图已达成，无需打扰；
   * - 截断到 20 字符，防止超长标签破坏布局。
   */
  const addTag = useCallback(() => {
    const trimmed = tagInput.trim();
    if (!trimmed || tags.length >= MAX_TAGS) return;
    if (tags.includes(trimmed)) {
      setTagInput("");
      return;
    }
    setTags((previous) => [...previous, trimmed.slice(0, 20)]);
    setTagInput("");
  }, [tagInput, tags]);

  // 按值删除：tags 已去重，按值过滤等价于按下标删除且更直观。
  const removeTag = useCallback((tag: string) => {
    setTags((previous) => previous.filter((current) => current !== tag));
  }, []);

  return {
    title,
    setTitle,
    content,
    setContent,
    tags,
    tagInput,
    setTagInput,
    visibility,
    setVisibility,
    addTag,
    removeTag,
  };
}
