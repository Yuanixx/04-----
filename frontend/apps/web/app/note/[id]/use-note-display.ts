/**
 * @file use-note-display.ts
 * @brief 展示状态 hook：图片索引、展开收起等纯展示状态。
 * @description 聚合详情页的展示型 useState 与派生值；不包含网络请求，保持可独立测试。
 */
import { useCallback, useEffect, useState } from "react";

/**
 * 详情页纯展示状态：评论回复展开集合与图片轮播下标。
 * 切换笔记时整体重置，避免上一篇的展开/轮播位置残留到新笔记。
 */
export function useNoteDisplay(noteId: number, imageCount: number) {
  const [expandedReplies, setExpandedReplies] = useState<Set<number>>(
    new Set(),
  );
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  useEffect(() => {
    setExpandedReplies(new Set());
    setCurrentImageIndex(0);
  }, [noteId]);

  const toggleReplies = useCallback((commentId: number) => {
    setExpandedReplies((current) => {
      const next = new Set(current);
      if (next.has(commentId)) next.delete(commentId);
      else next.add(commentId);
      return next;
    });
  }, []);
  const previousImage = useCallback(() => {
    setCurrentImageIndex((current) =>
      current === 0 ? imageCount - 1 : current - 1,
    );
  }, [imageCount]);
  const nextImage = useCallback(() => {
    setCurrentImageIndex((current) =>
      current === imageCount - 1 ? 0 : current + 1,
    );
  }, [imageCount]);
  return {
    expandedReplies,
    currentImageIndex,
    setCurrentImageIndex,
    toggleReplies,
    previousImage,
    nextImage,
  };
}
