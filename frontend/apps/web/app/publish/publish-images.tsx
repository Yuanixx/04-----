/**
 * @file publish-images.tsx
 * @brief 发布图片区组件：多图上传预览、排序与删除。
 * @description 数量超限隐藏添加入口；上传失败的项标记可单独重试不影响其余。
 */
/**
 * 发布页媒体区：上传按钮、隐藏 file input、图片预览网格。
 *
 * 职责：只负责"选文件 → 展示队列 → 删除单张"的交互呈现；
 * 校验/上传/URL 回收逻辑全部在 use-image-upload 中实现。
 */
import { MAX_IMAGES } from "./publish-constants";
import type { UploadedImage } from "./types";
import type { PublishFormController } from "./use-publish-form";

/** 上传中的旋转 spinner；aria-hidden 使读屏忽略纯装饰图形。 */
function UploadSpinner() {
  return (
    <svg
      className="h-4 w-4 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      {/* 底圈：低透明度圆环作为轨道。 */}
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      {/* 高亮弧段：随 animate-spin 旋转形成加载动画。 */}
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

/**
 * 主上传入口按钮。
 * 禁用条件（三选一即禁用）：草稿未水合 / 正在上传 / 图片槽位已满。
 */
function UploadButton({ form }: { form: PublishFormController }) {
  const disabled =
    !form.hydrated || form.uploading || form.imageSlotsRemaining === 0;
  return (
    <button
      // 不直接处理文件，而是触发隐藏 input 的原生文件选择对话框。
      onClick={() => form.fileRef.current?.click()}
      disabled={disabled}
      type="button"
      aria-label="添加图片"
      className={`inline-flex min-h-10 items-center gap-2 rounded-lg border px-4 py-2 text-small font-medium transition-all duration-200 active:scale-[0.97] ${form.uploading || form.imageSlotsRemaining === 0 ? "cursor-not-allowed border-border bg-gray-50 text-text-tertiary" : "border-border bg-surface text-text-primary hover:bg-neutral"}`}
    >
      {/* 上传中切换为 spinner 文案，给用户明确的进行中反馈。 */}
      {form.uploading ? (
        <>
          <UploadSpinner />
          <span>上传中...</span>
        </>
      ) : (
        <>
          <span className="text-base leading-none">📷</span>
          <span>添加图片</span>
        </>
      )}
    </button>
  );
}

/** 单张图片预览卡片：本地 blob 预览 + 失败角标 + 悬停删除按钮。 */
function ImagePreview({
  image,
  index,
  onRemove,
}: {
  image: UploadedImage;
  index: number;
  onRemove: (index: number) => void;
}) {
  return (
    <div className="group relative aspect-square min-w-0 overflow-hidden rounded-lg bg-gray-50">
      {/* localPreview 是本地 object URL：秒开无需等网络，与后端 url 解耦。 */}
      <img
        src={image.localPreview}
        alt={`第 ${index + 1} 张图片`}
        className="h-full w-full object-cover"
      />
      {/* 条件渲染失败角标：uploadError 存在说明该图未拿到后端 url。 */}
      {image.uploadError && (
        <div
          className="absolute inset-x-0 bottom-0 bg-semantic-error/90 px-1.5 py-1 text-center text-[10px] font-medium text-white"
          role="status"
        >
          上传失败
        </div>
      )}
      <button
        type="button"
        onClick={() => onRemove(index)}
        className="absolute right-1.5 top-1.5 flex size-8 items-center justify-center rounded-full bg-black/55 text-white opacity-100 transition-all duration-200 hover:bg-semantic-error/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white sm:size-6 sm:opacity-0 sm:group-hover:opacity-100"
        aria-label={`删除第 ${index + 1} 张图片`}
      >
        <svg
          className="h-3 w-3"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2.5}
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M6 18L18 6M6 6l12 12"
          />
        </svg>
      </button>
    </div>
  );
}

/**
 * 预览网格。
 * - 队列为空时整块不渲染（null），页面只显示上传按钮；
 * - key 用 index：图片项无稳定业务 id，且支持中途删除，
 *   删除只影响尾部渲染顺序，代价可接受。
 */
function PreviewGrid({ form }: { form: PublishFormController }) {
  if (form.images.length === 0) return null;
  return (
    <div className="grid grid-cols-3 gap-3 sm:grid-cols-4">
      {form.images.map((image, index) => (
        <ImagePreview
          key={index}
          image={image}
          index={index}
          onRemove={form.removeImage}
        />
      ))}
      {/* 还有剩余槽位才追加"+"虚线格，点击同样唤起同一个隐藏 input。 */}
      {form.imageSlotsRemaining > 0 && (
        <button
          type="button"
          onClick={() => form.fileRef.current?.click()}
          disabled={form.uploading}
          className="group flex aspect-square min-w-0 items-center justify-center rounded-lg border-2 border-dashed border-gray-200 text-text-tertiary transition-all duration-200 hover:border-primary/40 hover:text-primary/50 active:scale-[0.97] disabled:cursor-not-allowed"
          aria-label="添加更多图片"
        >
          <svg
            className="h-5 w-5 transition-transform duration-200 group-hover:scale-110"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={1.5}
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 4v16m8-8H4"
            />
          </svg>
        </button>
      )}
    </div>
  );
}

/** 媒体选择和预览区；file input 保持单一入口，两个按钮共享同一 ref。 */
export function PublishImages({ form }: { form: PublishFormController }) {
  return (
    <section className="px-5 py-4">
      <div className="mb-3 flex items-center gap-3">
        <UploadButton form={form} />
        {/* 视觉隐藏的原生 input：accept 白名单限制可选类型，multiple 支持批量选择。 */}
        <input
          ref={form.fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          multiple
          onChange={form.handleUpload}
          className="hidden"
        />
        {/* 已选计数仅在非空时出现，避免空态下的噪音信息。 */}
        {form.images.length > 0 && (
          <span className="text-caption tabular-nums text-text-tertiary">
            <span className="font-medium text-text-secondary">
              {form.images.length}
            </span>
            {" / "}
            {MAX_IMAGES} 张
          </span>
        )}
      </div>
      <PreviewGrid form={form} />
    </section>
  );
}
