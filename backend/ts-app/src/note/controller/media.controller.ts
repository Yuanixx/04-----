/**
 * @file media.controller.ts
 * @brief 媒体回放控制器：GET /media/* 通配路径流式返回已上传图片。
 * @description 加 @SkipApiWrapper 跳过 JSON 信封；委托存储实现 streamTo 管道输出，响应带 nosniff 与存储期 Content-Type。路径逃逸与文件缺失由存储层抛 BusinessException 转 404。
 */
import {
  CallHandler,
  Controller,
  ExecutionContext,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NestInterceptor,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Request, Response } from "express";
import { Observable, catchError } from "rxjs";
import { Public } from "../../common/decorators/public.decorator";
import { SkipApiWrapper } from "../../common/decorators/skip-api-wrapper.decorator";
import { BusinessException } from "../../common/exceptions/business-exception";
import { contentTypeFromKey } from "../storage/image-validation";
import { STORAGE_SERVICE, StorageService } from "../storage/storage.service";

/** multer 单文件上限，与 config.storage.maxImageBytes（10 MiB）一致；存储层仍按配置复核。 */
const UPLOAD_FILE_LIMIT = 10 * 1024 * 1024;

/**
 * multer 超限时先于 handler 抛出 PayloadTooLargeException（413）。
 * Java 契约要求超限返回 400 BAD_REQUEST 与存储层同文案，这里把 413 转译成
 * BusinessException，由全局过滤器输出 400；保留 multer 上限是为了避免
 * memoryStorage 把无界超限文件整体缓冲进内存。
 */
class OversizeImageGuard implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (err instanceof PayloadTooLargeException) {
          const mib = Math.floor(UPLOAD_FILE_LIMIT / (1024 * 1024));
          throw BusinessException.badRequest(
            `Image exceeds the ${mib} MiB limit`,
          );
        }
        throw err;
      }),
    );
  }
}

/** 上传的 multipart 文件（@UploadedFile 注入的 multer 文件对象）。 */
export interface UploadedImageFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/**
 * 媒体上传与回放接口（对应 Java MediaController）。
 * 上传通过 StorageService 返回公开 URL，笔记表只保存 URL；
 * 上传要求认证主体，回放端点匿名开放，因此存储层必须阻止路径穿越并只暴露预期媒体。
 */
@Controller()
export class MediaController {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storageService: StorageService,
  ) {}

  /**
   * 上传单张图片 — POST /api/v1/media/images（需登录），返回 URL 与相对路径，HTTP 201。
   * 未声明 contentType 时视为 application/octet-stream（本地存储不允许，返回 400）。
   */
  @Post("api/v1/media/images")
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    OversizeImageGuard,
    FileInterceptor("file", { limits: { fileSize: UPLOAD_FILE_LIMIT } }),
  )
  async uploadImage(
    @UploadedFile() file: UploadedImageFile | undefined,
  ): Promise<Record<string, string>> {
    if (file == null || file.size === 0) {
      throw BusinessException.badRequest("Image file is required");
    }
    let contentType = file.mimetype;
    if (contentType == null || contentType.trim().length === 0) {
      contentType = "application/octet-stream";
    }
    const stored = await this.storageService.store({
      originalFilename: file.originalname,
      contentType,
      content: file.buffer,
    });
    return { url: stored.url, relativePath: stored.relativePath };
  }

  /**
   * 回放存储中的媒体文件 — GET /media/**（匿名开放）。
   * 包含 .. 的路径被拒绝；返回带 nosniff 与一天缓存头的文件流，
   * 具体回放方式由 StorageService 实现决定（本地磁盘或 MinIO 对象存储）。
   */
  @Get("media/*splat")
  @Public()
  @SkipApiWrapper()
  async serveMedia(@Req() req: Request, @Res() res: Response): Promise<void> {
    // Express 用 /media/*splat 通配匹配，手动从 URI 截取子路径（含查询串时行为与 Java 一致）
    const relative = req.originalUrl.substring("/media/".length);
    if (relative.trim().length === 0 || relative.includes("..")) {
      throw BusinessException.badRequest("Invalid media path");
    }

    res.setHeader("Content-Type", contentTypeFromKey(relative));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=86400");
    await this.storageService.streamTo(relative, res);
  }
}
