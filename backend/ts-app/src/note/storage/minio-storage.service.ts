/**
 * @file minio-storage.service.ts
 * @brief MinIO/S3 存储实现：bucket 自举、校验后上传与流式回放。
 * @description ensureBucket 幂等自举（存在即跳过，连接失败包装统一错误且不盲目建桶）；putObject 失败包装 "Failed to persist media" 统一出口；S3 NoSuchKey 映射 Media not found——跨实现 404 语义一致。回放走 getObject 流管道不在内存攒整对象。
 */
import { Injectable } from "@nestjs/common";
import type { Response } from "express";
import type { Client } from "minio";
import type { Readable } from "stream";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { AppConfig } from "../../config/app-config";
import { buildMediaKey, extensionOf, validateImage } from "./image-validation";
import {
  StorageService,
  StoredMedia,
  StoredMediaRequest,
} from "./storage.service";

/**
 * MinIO/S3 对象存储实现。存储 key 布局与本地实现一致（{yyyy}/{MM}/{dd}/{uuid}.{ext}），
 * 返回 URL 仍为 publicBaseUrl + key（默认 /media），匿名回放继续走后端代理，
 * 因此上传内容校验是安全边界；bucket 在装配期由 ensureBucket() 幂等确保存在。
 */
@Injectable()
export class MinioStorageService implements StorageService {
  private readonly storageConfig: AppConfig["storage"];
  private readonly client: Client;

  /** @param client 注入 MinIO Client（便于测试替换为 mock）。 */
  constructor(storage: AppConfig["storage"], client: Client) {
    this.storageConfig = storage;
    this.client = client;
  }

  /**
   * 幂等确保 bucket 存在（已存在则跳过，不存在则创建）。
   * 由模块装配工厂调用并等待，失败抛 Error 阻止应用启动。
   */
  async ensureBucket(): Promise<void> {
    try {
      const exists = await this.client.bucketExists(
        this.storageConfig.minio.bucket,
      );
      if (!exists) {
        await this.client.makeBucket(this.storageConfig.minio.bucket);
      }
    } catch (err) {
      throw new Error(
        `Could not init MinIO bucket: ${this.storageConfig.minio.bucket}`,
        { cause: err },
      );
    }
  }

  /**
   * 校验大小、允许 MIME 与文件魔数后，以日期目录和 UUID 上传到 bucket。
   * @throws BusinessException 内容为空、过大、类型不允许或魔数不匹配时抛出
   * @throws Error 对象上传失败时抛出
   */
  async store(request: StoredMediaRequest): Promise<StoredMedia> {
    const verifiedContentType = validateImage(request, this.storageConfig);

    const key = buildMediaKey(extensionOf(verifiedContentType));

    const content = Buffer.from(request.content);
    try {
      await this.client.putObject(
        this.storageConfig.minio.bucket,
        key,
        content,
        content.length,
        { "Content-Type": verifiedContentType },
      );
    } catch (err) {
      throw new Error(`Failed to persist media at ${key}`, { cause: err });
    }

    const url = this.joinUrl(this.storageConfig.publicBaseUrl, key);
    return { relativePath: key, url };
  }

  /**
   * 把 bucket 中指定对象的媒体流式回放到响应对象；对象不存在（NoSuchKey）时抛 notFound。
   * Content-Type 等响应头由调用方（控制器）设置。
   */
  async streamTo(relativePath: string, res: Response): Promise<void> {
    let stream: Readable;
    try {
      stream = await this.client.getObject(
        this.storageConfig.minio.bucket,
        relativePath,
      );
    } catch (err) {
      const code = (err as { code?: string } | null | undefined)?.code;
      if (code === "NoSuchKey") {
        throw BusinessException.notFound("Media not found");
      }
      throw err instanceof Error
        ? err
        : new Error(`Failed to read media from storage: ${relativePath}`);
    }

    await new Promise<void>((resolvePromise, rejectPromise) => {
      stream.on("error", rejectPromise);
      res.on("error", rejectPromise);
      stream.pipe(res);
      stream.on("end", () => resolvePromise());
    });
  }

  /** @return 配置的公开基础 URL，不检查其可达性。 */
  getPublicBaseUrl(): string {
    return this.storageConfig.publicBaseUrl;
  }

  /** 去掉 base 末尾单个斜杠后拼接服务端生成的 key，避免双斜杠 URL。 */
  private joinUrl(base: string, key: string): string {
    const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;
    return trimmed + "/" + key;
  }
}
