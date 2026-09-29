import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Writable } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { AppConfig } from "../../config/app-config";
import { MediaController } from "../controller/media.controller";
import { LocalFileSystemStorageService } from "./local-file-system-storage.service";

/** 记录 setHeader 的 Writable 假响应，供 serveMedia 的管道完整结束。 */
class RecordingResponse extends Writable {
  headers: Array<[string, string]> = [];

  setHeader(name: string, value: string): void {
    this.headers.push([name, value]);
  }

  override _write(
    _chunk: Buffer,
    _encoding: string,
    callback: (error?: Error | null) => void,
  ): void {
    callback();
  }
}

/** streamTo 用的真实 Writable 假响应，pipe 可完整结束并触发 'end'。 */
function mockResponse() {
  const res = new Writable({
    write(
      _chunk: Buffer,
      _encoding: string,
      callback: (error?: Error | null) => void,
    ): void {
      callback();
    },
  });
  res.setHeader = vi.fn();
  return res as unknown as Response;
}

/** 单组上传样本：声明 MIME、真实字节与期望推导出的安全扩展名，供白名单用例循环断言。 */
interface ImageCase {
  contentType: string;
  bytes: Uint8Array;
  extension: string;
}

/** 构造指向临时目录的本地存储配置；MinIO 段仅为满足 AppConfig 类型完整性，本套件不连接。 */
function storageConfig(rootDir: string): AppConfig["storage"] {
  return {
    type: "local",
    rootDir,
    publicBaseUrl: "/media",
    maxImageBytes: 10485760,
    allowedContentTypes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
    minio: {
      endpoint: "localhost",
      port: 9000,
      useSsl: false,
      accessKey: "minioadmin",
      secretKey: "minioadmin123",
      bucket: "recsys-media",
    },
  };
}

/**
 * 本地媒体存储与匿名回放安全边界测试（对应 Java LocalFileSystemStorageServiceTest）。
 * 每例使用 mkdtemp 临时目录并在结束后清理，不污染工作区；
 * 覆盖允许格式、MIME 欺骗和 nosniff 响应。
 */
describe("LocalFileSystemStorageService", () => {
  let tempDir: string;
  let storage: LocalFileSystemStorageService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "note-storage-"));
    storage = new LocalFileSystemStorageService(storageConfig(tempDir));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 测试点：store 在四种白名单魔数输入下应入库并推导安全扩展名。
  // 预置：jpeg/png/gif/webp 四组真实魔数字节 + 恶意文件名 "attacker.html"；
  // 步骤：逐一上传并检查落盘；
  // 预期：URL 以 /media/ 开头、扩展名取自 MIME（.jpg/.png/.gif/.webp）、
  // 文件真实存在——判定只看字节不看文件名。
  it("accepts the four configured image signatures and derives safe extensions", async () => {
    const images: ImageCase[] = [
      {
        contentType: "image/jpeg",
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0x00]),
        extension: ".jpg",
      },
      {
        contentType: "image/png",
        bytes: new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
        ]),
        extension: ".png",
      },
      {
        contentType: "image/gif",
        bytes: new TextEncoder().encode("GIF89a-data"),
        extension: ".gif",
      },
      {
        contentType: "image/webp",
        bytes: new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42,
          0x50, 0x00,
        ]),
        extension: ".webp",
      },
    ];

    for (const image of images) {
      const stored = await storage.store({
        originalFilename: "attacker.html",
        contentType: image.contentType,
        content: image.bytes,
      });
      expect(stored.url.startsWith("/media/")).toBe(true);
      expect(stored.relativePath.endsWith(image.extension)).toBe(true);
      expect(fs.existsSync(storage.resolve(stored.relativePath))).toBe(true);
    }
  });

  // 测试点：store 在声明 image/png 但字节为 HTML 时应拒绝（防伪装脚本上传）。
  // 预置：HTML 脚本字节 + 图片扩展名文件名；步骤：调用 store 并捕获异常；
  // 预期：BusinessException 且消息含 "do not match"——魔数校验是第一道闸。
  it("rejects spoofed content type even when the filename looks like an image", async () => {
    const html = new TextEncoder().encode(
      "<html><script>alert(1)</script></html>",
    );

    await expect(
      storage.store({
        originalFilename: "payload.png",
        contentType: "image/png",
        content: html,
      }),
    ).rejects.toBeInstanceOf(BusinessException);
    await expect(
      storage.store({
        originalFilename: "payload.png",
        contentType: "image/png",
        content: html,
      }),
    ).rejects.toThrow("do not match");
  });

  // 测试点：streamTo 应把已存文件字节原样管道到响应（不改写不截断）。
  // 预置：先上传 PNG 字节；步骤：streamTo 到收集型 Writable；
  // 预期：收到的字节与上传内容逐字节相等。
  it("streams an existing file into the response", async () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    const stored = await storage.store({
      originalFilename: "payload.svg",
      contentType: "image/png",
      content: png,
    });
    const chunks: Buffer[] = [];
    const res = new Writable({
      write(
        chunk: Buffer,
        _encoding: string,
        callback: (error?: Error | null) => void,
      ): void {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    res.setHeader = vi.fn();

    await storage.streamTo(stored.relativePath, res as unknown as Response);

    expect(Buffer.concat(chunks).equals(Buffer.from(png))).toBe(true);
  });

  // 测试点：streamTo 在文件缺失时应抛 BusinessException("Media not found")。
  // 预置：不存在的相对路径；步骤：调用并捕获异常；
  // 预期：BusinessException 且消息含 "Media not found"——回放 404 走业务契约而非 500。
  it("throws notFound when the media file does not exist", async () => {
    const res = mockResponse();

    await expect(
      storage.streamTo("2026/01/01/missing.png", res),
    ).rejects.toBeInstanceOf(BusinessException);
    await expect(
      storage.streamTo("2026/01/01/missing.png", res),
    ).rejects.toThrow("Media not found");
  });

  // 测试点：streamTo 在 "../" 路径逃逸时应拒绝（防任意文件读取）。
  // 预置：相对路径 "../secret.txt"；步骤：调用并捕获异常；
  // 预期：BusinessException——可访问范围锁死在媒体根目录内。
  it("rejects path traversal in streamTo", async () => {
    await expect(
      storage.streamTo("../secret.txt", mockResponse()),
    ).rejects.toBeInstanceOf(BusinessException);
  });

  // 测试点：媒体响应应带 nosniff 头且 Content-Type 取存储值（禁浏览器嗅探）。
  // 预置：已上传 PNG + RecordingResponse；步骤：经 MediaController.serveMedia 回放；
  // 预期：X-Content-Type-Options=nosniff、Content-Type=image/png——防内容被执行。
  it("media responses disable mime sniffing", async () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
    ]);
    const stored = await storage.store({
      originalFilename: "payload.svg",
      contentType: "image/png",
      content: png,
    });
    const request = {
      originalUrl: "/media/" + stored.relativePath,
    } as unknown as Request;
    const response = new RecordingResponse();

    await new MediaController(storage).serveMedia(
      request,
      response as unknown as Response,
    );

    const headers = new Map(response.headers);
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Type")).toBe("image/png");
  });
});
