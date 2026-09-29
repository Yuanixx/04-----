/**
 * @file local-file-system-storage.service.ts
 * @brief 本地文件系统存储实现：上传落盘 yyyy/MM/dd 分片与流式回放。
 * @description StorageService 的 local 实现：扩展名取自 MIME 而非原始文件名（attacker.html 上传 PNG 也得 .png）；streamTo 校验相对路径防 ../ 逃逸，文件缺失抛 Media not found（404 业务契约而非 500）。
 */
import * as fs from "fs";
import * as path from "path";
import { Injectable } from "@nestjs/common";
import type { Response } from "express";
import { AppConfig } from "../../config/app-config";
import { BusinessException } from "../../common/exceptions/business-exception";
import { buildMediaKey, extensionOf, validateImage } from "./image-validation";
import {
  StorageService,
  StoredMedia,
  StoredMediaRequest,
} from "./storage.service";

/**
 * 本地文件系统存储实现（对应 Java LocalFileSystemStorageService），仅限本地开发用。
 * 图片写到 config.storage.rootDir 指定的本地目录下，按 yyyy/MM/dd 分子目录，
 * 文件名用 UUID 避免冲突。前端通过 GET /media/** 拿回去。
 *
 * 存储路径布局：{yyyy}/{MM}/{dd}/{uuid}.{ext}，拼上 publicBaseUrl 就是返回的 URL。
 * 匿名回放使上传内容校验和根目录隔离成为安全边界。
 */
@Injectable()
export class LocalFileSystemStorageService implements StorageService {
  private readonly storageConfig: AppConfig["storage"];
  private readonly root: string;

  /**
   * 规范化并创建存储根目录，失败即阻止 Bean 装配
   * （对应 Java 构造器 createDirectories + IllegalStateException）。
   */
  constructor(storage: AppConfig["storage"]) {
    this.storageConfig = storage;
    this.root = path.resolve(storage.rootDir);
    try {
      fs.mkdirSync(this.root, { recursive: true });
    } catch (err) {
      throw new Error(`Could not init local storage root: ${this.root}`, {
        cause: err,
      });
    }
  }

  /**
   * 校验大小、允许 MIME 与文件魔数后，以日期目录和 UUID 写入磁盘。
   * @throws BusinessException 内容为空、过大、类型不允许或魔数不匹配时抛出
   * @throws Error 目录创建或文件写入失败时抛出
   */
  async store(request: StoredMediaRequest): Promise<StoredMedia> {
    const verifiedContentType = validateImage(request, this.storageConfig);

    const key = buildMediaKey(extensionOf(verifiedContentType));
    const target = path.resolve(this.root, key);

    // 防路径穿越：resolve 后必须检查 target 还在 root 下，
    // 否则像 ../../etc/passwd 这种路径会泄漏非媒体文件出去
    if (!this.isUnderRoot(target)) {
      throw BusinessException.badRequest("Invalid storage path");
    }

    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(request.content));
    } catch (err) {
      throw new Error(`Failed to persist media at ${key}`, { cause: err });
    }

    const url = this.joinUrl(this.storageConfig.publicBaseUrl, key);
    return { relativePath: key, url };
  }

  /**
   * 把磁盘上的媒体流式回放到响应对象；文件不存在时抛 notFound。
   * 防路径穿越由 resolve() 完成；Content-Type 等响应头由调用方（控制器）设置。
   */
  async streamTo(relativePath: string, res: Response): Promise<void> {
    const filePath = this.resolve(relativePath);
    if (!fs.existsSync(filePath)) {
      throw BusinessException.notFound("Media not found");
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const stream = fs.createReadStream(filePath);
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

  /**
   * 把存储相对路径解析成磁盘绝对路径。
   * @throws BusinessException 路径穿越时抛
   */
  resolve(relativePath: string): string {
    // 防路径穿越，同 store 里的检查，这里不能省
    const target = path.resolve(this.root, relativePath);
    if (!this.isUnderRoot(target)) {
      throw BusinessException.badRequest("Invalid storage path");
    }
    return target;
  }

  /** 分段安全的根目录包含判断，避免 "root2/..." 这类字符串前缀误判。 */
  private isUnderRoot(target: string): boolean {
    return target === this.root || target.startsWith(this.root + path.sep);
  }

  /** 去掉 base 末尾单个斜杠后拼接服务端生成的 key，避免双斜杠 URL。 */
  private joinUrl(base: string, key: string): string {
    const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;
    return trimmed + "/" + key;
  }
}
