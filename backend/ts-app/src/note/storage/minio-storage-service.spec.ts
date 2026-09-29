import { Readable, Writable } from "stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "minio";
import type { Response } from "express";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { AppConfig } from "../../config/app-config";
import { MinioStorageService } from "./minio-storage.service";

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

/** 全 vi.fn 的 MinIO client mock，与真实 Client 的 Promise 签名对齐。 */
function createMockClient() {
  return {
    bucketExists: vi.fn(),
    makeBucket: vi.fn(),
    putObject: vi.fn(),
    getObject: vi.fn(),
  } as unknown as Client;
}

function minioConfig(): AppConfig["storage"] {
  return {
    type: "minio",
    rootDir: "./data/media",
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

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

/**
 * MinIO/S3 对象存储实现测试（对应 MinioStorageService 契约）。
 * client 全部用 vi.fn mock，覆盖 bucket 初始化、上传校验/成功、回放成功与 NoSuchKey。
 */
describe("MinioStorageService", () => {
  let client: ReturnType<typeof createMockClient>;
  let service: MinioStorageService;

  beforeEach(() => {
    client = createMockClient();
    service = new MinioStorageService(minioConfig(), client);
  });

  // 测试点：ensureBucket 在 bucket 不存在时应自动创建（冷启动自举）。
  // 预置：bucketExists 返回 false；步骤：调用 ensureBucket；
  // 预期：对 "recsys-media" 依次执行存在性检查与 makeBucket，部署无需人工预建桶。
  it("creates the bucket when it does not exist", async () => {
    client.bucketExists.mockResolvedValue(false);
    client.makeBucket.mockResolvedValue(undefined);

    await service.ensureBucket();

    expect(client.bucketExists).toHaveBeenCalledWith("recsys-media");
    expect(client.makeBucket).toHaveBeenCalledWith("recsys-media");
  });

  // 测试点：ensureBucket 在 bucket 已存在时应跳过创建（初始化幂等）。
  // 预置：bucketExists 返回 true；步骤：调用 ensureBucket；
  // 预期：仅做存在性检查，makeBucket 未被调用，重复启动不报错。
  it("skips bucket creation when it already exists", async () => {
    client.bucketExists.mockResolvedValue(true);

    await service.ensureBucket();

    expect(client.bucketExists).toHaveBeenCalledWith("recsys-media");
    expect(client.makeBucket).not.toHaveBeenCalled();
  });

  // 测试点：ensureBucket 在连接失败时应抛统一初始化错误且不盲目建桶。
  // 预置：bucketExists 拒绝（"connection refused"）；步骤：调用并捕获异常；
  // 预期：错误消息含 "Could not init MinIO bucket: recsys-media"、
  // makeBucket 未被调用——装配期即失败，不掩盖配置问题。
  it("throws Error when bucket init fails", async () => {
    client.bucketExists.mockRejectedValue(new Error("connection refused"));

    await expect(service.ensureBucket()).rejects.toThrow(
      "Could not init MinIO bucket: recsys-media",
    );
    expect(client.makeBucket).not.toHaveBeenCalled();
  });

  // 测试点：store 在空字节输入下应以 BusinessException 拒绝且无存储副作用。
  // 预置：0 字节内容；步骤：调用 store 并捕获异常；
  // 预期：抛 BusinessException、putObject 未被调用。
  it("rejects empty payload with BusinessException", async () => {
    await expect(
      service.store({
        originalFilename: "empty.png",
        contentType: "image/png",
        content: new Uint8Array(0),
      }),
    ).rejects.toBeInstanceOf(BusinessException);
    expect(client.putObject).not.toHaveBeenCalled();
  });

  // 测试点：store 在超过 10MiB 时应以 BusinessException 拒绝。
  // 预置：10485761 字节内容（恰好超限 1 字节）；步骤：调用 store；
  // 预期：错误消息含 "Image exceeds the 10 MiB limit"、putObject 未被调用
  // （限制在写存储前生效，防大包撑爆内存与带宽）。
  it("rejects payload over the size limit with BusinessException", async () => {
    const oversized = new Uint8Array(10485761);

    await expect(
      service.store({
        originalFilename: "big.png",
        contentType: "image/png",
        content: oversized,
      }),
    ).rejects.toThrow("Image exceeds the 10 MiB limit");
    expect(client.putObject).not.toHaveBeenCalled();
  });

  // 测试点：store 在非白名单 MIME（text/html）下应以 BusinessException 拒绝。
  // 预置：contentType="text/html" 的 HTML 内容；步骤：调用 store；
  // 预期：错误消息含 "Unsupported content type"、putObject 未被调用
  // （可执行内容不得进入对象存储）。
  it("rejects unsupported content type with BusinessException", async () => {
    await expect(
      service.store({
        originalFilename: "page.html",
        contentType: "text/html",
        content: new TextEncoder().encode("<html>hi</html>"),
      }),
    ).rejects.toThrow("Unsupported content type");
    expect(client.putObject).not.toHaveBeenCalled();
  });

  // 测试点：store 在字节魔数与声明 MIME 不符时应拒绝（防伪装成图片的脚本）。
  // 预置：声明 image/png 但内容为 HTML 脚本；步骤：调用 store；
  // 预期：错误消息含 "do not match"、putObject 未被调用——与本地实现同规则。
  it("rejects bytes that do not match the declared content type", async () => {
    const html = new TextEncoder().encode(
      "<html><script>alert(1)</script></html>",
    );

    await expect(
      service.store({
        originalFilename: "payload.png",
        contentType: "image/png",
        content: html,
      }),
    ).rejects.toThrow("do not match");
    expect(client.putObject).not.toHaveBeenCalled();
  });

  // 测试点：store 在合法图片下应写入一次并返回日期分片 key 与 /media 前缀 URL。
  // 预置：PNG 魔数字节 + 恶意文件名 "attacker.html"（验证扩展名取自 MIME）；
  // 步骤：调用 store 并检查 putObject 参数与返回值；
  // 预期：putObject 一次（bucket/key/Buffer/长度/Content-Type 五参）、
  // relativePath 以 .png 结尾且匹配 yyyy/MM/dd/ 分片、url=/media/+relativePath。
  it("stores a validated image and returns key and public url", async () => {
    client.putObject.mockResolvedValue({ etag: "etag", versionId: null });

    const stored = await service.store({
      originalFilename: "attacker.html",
      contentType: "image/png",
      content: PNG_BYTES,
    });

    expect(client.putObject).toHaveBeenCalledTimes(1);
    expect(client.putObject.mock.calls[0]).toEqual([
      "recsys-media",
      expect.any(String),
      expect.any(Buffer),
      expect.any(Number),
      { "Content-Type": "image/png" },
    ]);
    expect(stored.relativePath.endsWith(".png")).toBe(true);
    expect(stored.relativePath).toMatch(/^\d{4}\/\d{2}\/\d{2}\//);
    expect(stored.url).toBe("/media/" + stored.relativePath);
  });

  // 测试点：store 在 S3 写失败时应包装为 "Failed to persist media" 统一出口。
  // 预置：putObject 拒绝（"network error"）；步骤：调用 store 并捕获异常；
  // 预期：错误消息以 "Failed to persist media at " 开头，不裸抛 SDK 错误。
  it("throws Error when putObject fails", async () => {
    client.putObject.mockRejectedValue(new Error("network error"));

    await expect(
      service.store({
        originalFilename: "payload.png",
        contentType: "image/png",
        content: PNG_BYTES,
      }),
    ).rejects.toThrow("Failed to persist media at ");
  });

  // 测试点：streamTo 应把 getObject 流原样管道到响应（不在内存攒整对象）。
  // 预置：getObject 返回含 "image-bytes" 的可读流 + 真实 Writable 假响应；
  // 步骤：streamTo("2026/01/01/some.png", res)；
  // 预期：getObject 以 (bucket, key) 调用、响应收到完整字节。
  it("streams an object into the response", async () => {
    client.getObject.mockResolvedValue(
      Readable.from([Buffer.from("image-bytes")]),
    );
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

    await service.streamTo("2026/01/01/some.png", res as unknown as Response);

    expect(client.getObject).toHaveBeenCalledWith(
      "recsys-media",
      "2026/01/01/some.png",
    );
    expect(Buffer.concat(chunks).toString()).toBe("image-bytes");
  });

  // 测试点：streamTo 在 S3 NoSuchKey 时应映射为 "Media not found" 的 BusinessException。
  // 预置：getObject 拒绝且错误 code="NoSuchKey"；步骤：两次调用 streamTo；
  // 预期：均为 BusinessException 且消息含 "Media not found"——跨实现 404 语义一致。
  it("throws notFound when the object does not exist (NoSuchKey)", async () => {
    const noSuchKey = new Error("The specified key does not exist.");
    (noSuchKey as { code?: string }).code = "NoSuchKey";
    client.getObject.mockRejectedValue(noSuchKey);
    const res = mockResponse();

    await expect(
      service.streamTo("2026/01/01/missing.png", res),
    ).rejects.toBeInstanceOf(BusinessException);
    await expect(
      service.streamTo("2026/01/01/missing.png", res),
    ).rejects.toThrow("Media not found");
  });
});
