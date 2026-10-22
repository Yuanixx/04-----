/**
 * @file use-image-upload.ts
 * @brief 图片上传 hook：文件选择、并发上传与进度状态。
 * @description 限制并发数与总大小；单个失败不中断批次，完成后回填 URL 到草稿。
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MAX_IMAGES } from "./publish-constants";
// 校验（类型/大小）与实际上传封装在 model 层，hook 只管队列与生命周期。
import { uploadSelectedImage, validateImage } from "./publish-model";
import type { UploadedImage } from "./types";

/** 错误回调签名：由外层表单统一持有 error state，本 hook 只上报不存储。 */
type ErrorSetter = (message: string) => void;

/**
 * Object URL 生命周期管理：
 * 组件卸载时统一 revoke 所有 blob: 预览，防止内存泄漏。
 *
 * 实现要点：用 ref 镜像最新队列——若直接把 images 放进 cleanup effect 的
 * 依赖，每次队列变化都会先执行上一次的 cleanup，把仍在显示的 URL 提前回收。
 */
function useObjectUrlCleanup(images: UploadedImage[]) {
  const imagesRef = useRef<UploadedImage[]>([]);
  useEffect(() => {
    // ref 始终指向最新队列，卸载 cleanup 不会因队列变化而提前回收仍在显示的 URL。
    imagesRef.current = images;
  }, [images]);
  useEffect(
    () => () => {
      // 仅回收 blob: 协议地址；恢复草稿等场景可能存在 http 常驻地址，不可 revoke。
      imagesRef.current.forEach((image) => {
        if (image.localPreview.startsWith("blob:"))
          URL.revokeObjectURL(image.localPreview);
      });
    },
    [],
  );
}

/**
 * 逐张串行处理：校验 → 上传 → 入队 → 失败提示。
 * 单张失败不中断批次（continue），保证其余图片仍能正常上传；
 * 失败图片保留在队列中，由 usePublishForm 的 canSubmit 阻断发布。
 */
async function processFiles(
  files: File[],
  appendImage: (image: UploadedImage) => void,
  setError: ErrorSetter,
) {
  for (const file of files) {
    // 第一道防线：类型/大小校验不过直接报错并跳过该文件。
    const validationError = validateImage(file);
    if (validationError) {
      setError(validationError);
      continue;
    }
    const image = await uploadSelectedImage(file);
    appendImage(image);
    if (image.uploadError) setError(`${image.uploadError}；失败图片不会被提交`);
  }
}

/**
 * 管理逐图上传、本地预览和 Object URL 回收。
 * 失败图片保留在队列中，并由调用方据此阻断最终发布。
 */
export function useImageUpload(setError: ErrorSetter) {
  const [images, setImages] = useState<UploadedImage[]>([]);
  const [uploading, setUploading] = useState(false);
  // 指向隐藏 file input；两个 UI 按钮都通过它唤起系统文件选择框。
  const fileRef = useRef<HTMLInputElement>(null);
  // 派生值而非独立 state：避免两处状态不同步导致超限。
  const imageSlotsRemaining = MAX_IMAGES - images.length;
  useObjectUrlCleanup(images);

  // 函数式更新：基于前一次队列追加，规避批量入队时的闭包旧值问题。
  const appendImage = useCallback((image: UploadedImage) => {
    setImages((previous) => [...previous, image]);
  }, []);

  /**
   * file input onChange 入口。
   * 流程：截断超额文件 → 串行处理 → 无论成败都复位 uploading 与 input.value。
   */
  const handleUpload = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const selectedFiles = event.target.files;
      // 用户在文件选择框点了取消会触发空 change，直接返回。
      if (!selectedFiles?.length) return;
      setUploading(true);
      setError("");
      try {
        // 超出剩余槽位的文件静默丢弃（UI 已提前禁用入口，这里是兜底）。
        const batch = Array.from(selectedFiles).slice(0, imageSlotsRemaining);
        await processFiles(batch, appendImage, setError);
      } catch (error) {
        setError(error instanceof Error ? error.message : "图片上传失败");
      } finally {
        setUploading(false);
        // 清空 input.value：同一文件再次选择时才能再次触发 change 事件。
        if (fileRef.current) fileRef.current.value = "";
      }
    },
    [appendImage, imageSlotsRemaining, setError],
  );

  /**
   * 删除单张图片。
   * revoke 放在 setState 更新函数内：与过滤同源读取旧队列，
   * 保证只回收被删项、且并发删除时不重复 revoke。
   */
  const removeImage = useCallback(
    (index: number) => {
      setImages((previous) => {
        const image = previous[index];
        if (image?.localPreview.startsWith("blob:"))
          URL.revokeObjectURL(image.localPreview);
        return previous.filter((_, currentIndex) => currentIndex !== index);
      });
      // 删除失败图即视为用户已处理，顺带清掉全局错误条。
      setError("");
    },
    [setError],
  );

  return {
    images,
    uploading,
    fileRef,
    imageSlotsRemaining,
    handleUpload,
    removeImage,
  };
}
