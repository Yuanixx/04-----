/**
 * @file use-publish-form.ts
 * @brief 发布表单 hook：字段状态、校验与提交编排。
 * @description 聚合文本与图片状态推导 canPublish；提交调用 notes 服务，成功清理草稿并跳转。
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useImageUpload } from "./use-image-upload";
import { usePublishDraft } from "./use-publish-draft";

/**
 * 编排草稿、逐图上传和最终创建请求。
 * 任一步失败都会保留用户输入，失败图片必须删除或重选后才能发布。
 *
 * 状态机（提交维度）：idle → submitting → 成功跳转首页 / 失败回 idle 并展示 error。
 * 上传维度由 useImageUpload 内部管理，两者通过 canSubmit 汇合互斥。
 */
export function usePublishForm() {
  const router = useRouter();
  // hydrated：首帧渲染后置 true，用于区分 SSR/水合前后的可交互状态，
  // 防止恢复逻辑未就绪时用户输入被后续状态覆盖。
  const [hydrated, setHydrated] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // 全页共享错误条文案；上传与提交都写入同一处，UI 只需渲染一次。
  const [error, setError] = useState("");
  const draft = usePublishDraft();
  // 上传 hook 复用外层 setError，错误统一在页面顶部展示。
  const upload = useImageUpload(setError);
  // 任一图片没有后端 url 即视为存在失败图，禁止发布。
  const hasFailedImages = upload.images.some((image) => !image.url);
  /**
   * 发布按钮的总闸：
   * 标题非空 + 非提交中 + 非上传中 + 无失败图 + 已水合。
   * 派生计算而非 state，保证任何相关状态变化后立即正确。
   */
  const canSubmit =
    hydrated &&
    draft.title.trim().length > 0 &&
    !submitting &&
    !upload.uploading &&
    !hasFailedImages;

  useEffect(() => setHydrated(true), []);

  /**
   * 提交笔记。
   * - 动态 import noteService：把请求库拆到独立 chunk，首屏不加载；
   * - trim 后再校验标题，纯空白输入视同空；
   * - 成功后 router.push("/") 离开页面，无需手动清空草稿；
   * - 失败仅设置 error，所有输入原样保留供用户修改重试。
   */
  const handleSubmit = useCallback(async () => {
    if (!draft.title.trim() || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const { noteService } = await import("@/services/notes");
      await noteService.createNote({
        title: draft.title.trim(),
        content: draft.content.trim(),
        visibility: draft.visibility,
        // 空数组归一化为 undefined：不向后端发送空集合字段。
        tags: draft.tags.length > 0 ? draft.tags : undefined,
        images:
          upload.images.length > 0
            ? upload.images.map((image) => ({
                // 非 null 断言安全：canSubmit 已确保所有 url 均已生成。
                url: image.url!,
                width: image.width,
                height: image.height,
              }))
            : undefined,
      });
      router.push("/");
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : "发布失败，请重试",
      );
    } finally {
      // 无论成败都退出 submitting，避免异常路径下按钮永久禁用。
      setSubmitting(false);
    }
  }, [
    draft.content,
    draft.tags,
    draft.title,
    draft.visibility,
    router,
    submitting,
    upload.images,
  ]);

  return {
    ...draft,
    ...upload,
    hydrated,
    submitting,
    error,
    canSubmit,
    handleSubmit,
  };
}

/** 发布页视图消费的完整表单控制器类型。 */
export type PublishFormController = ReturnType<typeof usePublishForm>;
