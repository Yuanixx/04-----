/**
 * @file publish-constants.ts
 * @brief 发布页常量：图片上限、尺寸限制与类目选项。
 * @description 集中魔法数字与选项列表供表单校验与 UI 复用；与服务端契约同步维护。
 */
import type { PublishVisibility } from "./types";

// 客户端限制镜像后端校验，用于即时反馈；服务端仍是最终可信校验边界。
export const MAX_TITLE = 200;
export const MAX_CONTENT = 10_000;
export const MAX_IMAGES = 9;
export const MAX_TAGS = 5;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export const VISIBILITY_OPTIONS: { value: PublishVisibility; label: string }[] =
  [
    { value: "PUBLIC", label: "公开" },
    { value: "PRIVATE", label: "私密" },
    { value: "FOLLOWERS", label: "仅关注者" },
  ];
