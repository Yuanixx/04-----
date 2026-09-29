/**
 * @file storage.service.ts
 * @brief 存储抽象接口与工厂：按 AppConfig.storage.type 选择 local/minio 实现。
 * @description 定义 store/streamTo/resolve/ensureBucket 契约；两个实现的校验规则、URL 形状与错误语义完全一致，切换存储后端不影响上层契约。
 */
import { BusinessException } from "../../common/exceptions/business-exception";
import type { Response } from "express";

/**
 * 媒体存储接口（对应 Java StorageService），定义怎么把上传的图片存起来并返回可访问的 URL。
 * 现有实现：LocalFileSystemStorageService（本地磁盘）与 MinioStorageService（MinIO/S3 对象存储）。
 */
export interface StorageService {
  /**
   * 存一段媒体数据，返回它存好后的路径和公开 URL。
   * @throws BusinessException content-type 不支持或超大小上限时抛
   */
  store(request: StoredMediaRequest): Promise<StoredMedia>;

  /**
   * 把存储中指定相对路径的媒体流式回放到响应对象；不存在时抛 notFound。
   * Content-Type 等响应头由调用方（控制器）设置。
   */
  streamTo(relativePath: string, res: Response): Promise<void>;

  /** 返回客户端访问存储媒体的公开 base URL，如 /media 或完整 CDN URL。 */
  getPublicBaseUrl(): string;
}

/** 注入 token，对应 Java StorageService 接口在 Spring 容器中的 Bean 类型。 */
export const STORAGE_SERVICE = Symbol("STORAGE_SERVICE");

/**
 * 与 Web 层解耦的不可变存储请求（对应 Java StorageService.StoredMediaRequest）。
 * originalFilename 仅作元数据，不得直接作为存储路径；实现仍需核验文件内容。
 */
export interface StoredMediaRequest {
  originalFilename: string;
  contentType: string;
  content: Uint8Array;
}

/** 不可变存储结果（对应 Java StorageService.StoredMedia）。 */
export interface StoredMedia {
  relativePath: string;
  url: string;
}
