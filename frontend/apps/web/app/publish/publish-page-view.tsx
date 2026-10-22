/**
 * @file publish-page-view.tsx
 * @brief 发布页视图编排组件：头部/编辑器/图片区的组合。
 * @description 接收表单 hook 结果并分发；提交失败保留完整草稿并滚动到错误位置。
 */
/**
 * 发布页视图层：把 header、错误条、编辑区、上传区、提示脚注组装成单卡片布局。
 * 本文件不持有状态、不发请求，一切交互经 form 控制器回调。
 */
import { MAX_IMAGES } from "./publish-constants";
import { PublishEditor } from "./publish-editor";
import { PublishError, PublishHeader } from "./publish-header";
import { PublishImages } from "./publish-images";
import type { PublishFormController } from "./use-publish-form";

/** 卡片底部静态约束说明：与 publish-model 的校验上限保持文案一致。 */
function EditorFooter() {
  return (
    <footer className="flex items-center gap-1.5 border-t border-border bg-neutral/50 px-5 py-3">
      <svg
        className="h-3.5 w-3.5 shrink-0 text-text-tertiary"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={1.5}
        aria-hidden="true"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
        />
      </svg>
      <p className="text-caption text-text-tertiary">
        单张图片不超过 10MB，单篇笔记最多 {MAX_IMAGES} 张
      </p>
    </footer>
  );
}

/** 组合发布页各状态域，不在视图层发起网络请求。 */
export function PublishPageView({ form }: { form: PublishFormController }) {
  return (
    // 居中限宽容器：大屏下表单不至于过宽，移动端自适应留白。
    <div className="mx-auto w-full max-w-3xl px-4 py-5 sm:px-6 sm:py-8">
      {/* 顶部标题栏（含发布按钮），提交可用性由 form.canSubmit 决定。 */}
      <PublishHeader form={form} />
      {/* 全局错误条：上传校验失败与提交失败共用同一 message 源。 */}
      <PublishError message={form.error} />
      <div className="card overflow-hidden">
        <PublishEditor form={form} />
        <PublishImages form={form} />
        <EditorFooter />
      </div>
    </div>
  );
}
