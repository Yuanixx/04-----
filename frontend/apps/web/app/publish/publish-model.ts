/**
 * @file publish-model.ts
 * @brief 发布领域模型：表单状态类型与校验纯函数。
 * @description 定义草稿结构与 canPublish 推导规则；校验逻辑纯函数化便于回归验证。
 */
import { getApiBase } from "@/lib/api-base";
import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_BYTES } from "./publish-constants";
import type { UploadedImage } from "./types";

interface ImageDimensions {
  width: number;
  height: number;
}

function readImageDimensions(localPreview: string): Promise<ImageDimensions> {
  const image = new Image();
  image.src = localPreview;
  return new Promise((resolve) => {
    image.onload = () =>
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve({ width: 400, height: 400 });
  });
}

async function readUploadError(response: Response): Promise<string> {
  const result = await response.json().catch(() => null);
  return result?.message || `图片上传失败（HTTP ${response.status}）`;
}

async function uploadPersistentUrl(file: File): Promise<string> {
  const formData = new FormData();
  formData.append("file", file);
  const token = localStorage.getItem("token");
  const response = await fetch(`${getApiBase()}/media/images`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  });
  if (!response.ok) throw new Error(await readUploadError(response));

  const result = await response.json();
  const url = result.data?.url || result.url;
  if (!url) throw new Error("图片上传失败，请删除后重新选择");
  return String(url);
}

/** 在创建 Object URL 前校验文件，返回可直接展示的中文错误。 */
export function validateImage(file: File): string | null {
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    return `不支持 ${file.name} 的文件类型，仅支持 JPEG、PNG、WebP 和 GIF`;
  }
  if (file.size > MAX_IMAGE_BYTES)
    return `${file.name} 超过 10MB，未加入发布内容`;
  return null;
}

/**
 * 上传一张图片并保留本地预览。
 * 后端失败时 url 保持 null，确保 blob 地址永远不会进入发布 JSON。
 */
export async function uploadSelectedImage(file: File): Promise<UploadedImage> {
  const localPreview = URL.createObjectURL(file);
  const dimensions = await readImageDimensions(localPreview);
  try {
    const url = await uploadPersistentUrl(file);
    return { url, ...dimensions, localPreview };
  } catch (error) {
    const uploadError =
      error instanceof Error ? error.message : "图片上传失败，请删除后重新选择";
    return { url: null, ...dimensions, localPreview, uploadError };
  }
}
