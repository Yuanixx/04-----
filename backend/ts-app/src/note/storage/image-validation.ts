/**
 * @file image-validation.ts
 * @brief 图片字节校验纯函数：魔数识别、大小上限与 MIME 白名单匹配。
 * @description 判定只看字节不看文件名：魔数与声明 MIME 不符即拒绝（防伪装脚本）；本地与 MinIO 两个存储实现共享同一规则，保证安全边界一致。
 */
import { randomUUID } from "crypto";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { StoredMediaRequest } from "./storage.service";

/** 校验图片所需的存储配置子集（local 与 minio 实现共用）。 */
export interface ImageValidationOptions {
  maxImageBytes: number;
  allowedContentTypes: string[];
}

/**
 * 同时核对声明 MIME 和文件头，防止把 HTML/SVG 等主动内容伪装成可匿名回放图片。
 * @throws BusinessException 内容为空、过大、类型不允许或魔数不匹配时抛出
 * @return 探测并校验通过的规范化 content type
 */
export function validateImage(
  request: StoredMediaRequest,
  options: ImageValidationOptions,
): string {
  if (request.content.length === 0) {
    throw BusinessException.badRequest("Image payload is empty");
  }
  if (request.content.length > options.maxImageBytes) {
    const mib = Math.floor(options.maxImageBytes / (1024 * 1024));
    throw BusinessException.badRequest(`Image exceeds the ${mib} MiB limit`);
  }
  const contentType = request.contentType.trim().toLowerCase();
  if (!options.allowedContentTypes.includes(contentType)) {
    throw BusinessException.badRequest(
      "Unsupported content type: " + request.contentType,
    );
  }
  const detected = detectContentType(request.content);
  if (contentType !== detected) {
    throw BusinessException.badRequest(
      "Image bytes do not match declared content type",
    );
  }
  return detected;
}

/** 只从已验证 MIME 推导安全扩展名，故意忽略客户端原始文件名。 */
export function extensionOf(contentType: string): string {
  switch (contentType) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    default:
      return "";
  }
}

/**
 * 生成与本地实现一致的日期目录 + UUID 存储 key：{yyyy}/{MM}/{dd}/{uuid}.{ext}。
 * local 与 minio 共用同一布局，保证回放 URL 结构不变。
 */
export function buildMediaKey(ext: string): string {
  const now = new Date();
  const dateDir =
    `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}` +
    `/${String(now.getDate()).padStart(2, "0")}`;
  return `${dateDir}/${randomUUID()}${ext}`;
}

/**
 * 按存储生成的安全扩展名推断回放 MIME（Node 无 probeContentType，直接按扩展名映射；
 * 存储只写入四种已验证格式，兜底返回二进制流类型）。
 */
export function contentTypeFromKey(key: string): string {
  const name = key.toLowerCase();
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

/** 根据允许格式的固定魔数识别内容；无法识别时返回 null。 */
function detectContentType(content: Uint8Array): string | null {
  if (startsWith(content, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (startsWith(content, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (
    startsWithAscii(content, 0, "GIF87a") ||
    startsWithAscii(content, 0, "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    content.length >= 12 &&
    startsWithAscii(content, 0, "RIFF") &&
    startsWithAscii(content, 8, "WEBP")
  ) {
    return "image/webp";
  }
  return null;
}

function startsWith(content: Uint8Array, signature: number[]): boolean {
  if (content.length < signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i++) {
    if (content[i] !== signature[i]) {
      return false;
    }
  }
  return true;
}

/** 在给定偏移逐字节比较 ASCII 签名，先做长度边界检查以避免越界。 */
function startsWithAscii(
  content: Uint8Array,
  offset: number,
  signature: string,
): boolean {
  if (content.length < offset + signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i++) {
    if (content[offset + i] !== signature.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}
