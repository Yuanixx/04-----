/**
 * @file types.ts
 * @brief 发布页共享类型：草稿、图片项与组件 props 声明。
 * @description 集中页面内部契约；图片项携带上传状态机（pending/done/error）。
 */
/**
 * 发布页支持的可见范围。
 * 字面量联合而非 string：非法值在编译期即被拦截，
 * 且取值需与后端 API 的 visibility 枚举保持一致。
 */
export type PublishVisibility = "PUBLIC" | "PRIVATE" | "FOLLOWERS";

/**
 * 上传队列项；url 只能是后端持久地址，localPreview 仅用于当前浏览器预览。
 *
 * 状态语义：
 * - url === null：上传尚未完成或已失败，该图不可进入最终提交载荷；
 * - uploadError 存在：本次上传失败的原因，UI 据此渲染"上传失败"角标；
 * - localPreview：本地 object URL（blob: 前缀），卸载/删除时必须 revoke。
 */
export interface UploadedImage {
  url: string | null;
  width: number;
  height: number;
  localPreview: string;
  uploadError?: string;
}
