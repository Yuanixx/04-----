/**
 * @file featured-model.ts
 * @brief 精选位领域模型：轮播数据结构与自动播放参数推导。
 * @description 把精选接口响应映射为轮播项；纯函数无副作用。
 */
/**
 * 首页精选轮播的纯模型：以 activeIndex 为中心展开 5 个卡位（-2..2），
 * 每个卡位对应固定的位移/缩放/透明度与层级。纯函数无副作用，便于独立测试。
 */
import type { MockNotePreview } from "@/lib/mock-notes";

/** 自动轮播间隔；与 reduced-motion 降级逻辑无关，仅控制定时器节奏。 */
export const AUTO_PLAY_MS = 3_000;
/** 相对当前卡的卡位偏移：0 是中心，负左正右，共 5 张可见。 */
export const SLOT_OFFSETS = [-2, -1, 0, 1, 2] as const;
export type SlotOffset = (typeof SLOT_OFFSETS)[number];

/** 单个卡位的渲染数据：offset 决定样式槽位，index/wrapIndex 保证环形取模。 */
export interface FeaturedSlot {
  offset: SlotOffset;
  index: number;
  note: MockNotePreview;
}

/** 各卡位的位移/缩放/透明度样式：中心全尺寸，两侧递减，形成景深效果。 */
export const SLOT_CLASS_NAMES: Record<SlotOffset, string> = {
  [-2]: "-translate-x-[160%] scale-[0.66] opacity-35 sm:-translate-x-[200%] sm:scale-[0.72] xl:-translate-x-[220%]",
  [-1]: "-translate-x-[105%] scale-[0.82] opacity-70 sm:-translate-x-[125%] xl:-translate-x-[135%] xl:scale-[0.86]",
  0: "-translate-x-1/2 scale-100 opacity-100",
  1: "translate-x-[5%] scale-[0.82] opacity-70 sm:translate-x-[25%] xl:translate-x-[35%] xl:scale-[0.86]",
  2: "translate-x-[60%] scale-[0.66] opacity-35 sm:translate-x-full sm:scale-[0.72] xl:translate-x-[120%]",
};

export const SLOT_Z_INDEX: Record<SlotOffset, string> = {
  [-2]: "z-0",
  [-1]: "z-10",
  0: "z-30",
  1: "z-10",
  2: "z-0",
};

/** 环形取模：JS % 对负数方向不同，双取模保证任意负偏移都落在 [0, count)。 */
export function wrapIndex(index: number, count: number): number {
  return ((index % count) + count) % count;
}

/** 由当前下标推导 5 个卡位内容；notes 为空时调用方需自行兜底。 */
export function getFeaturedSlots(
  activeIndex: number,
  notes: MockNotePreview[],
): FeaturedSlot[] {
  return SLOT_OFFSETS.map((offset) => {
    const index = wrapIndex(activeIndex + offset, notes.length);
    return { offset, index, note: notes[index] };
  });
}
