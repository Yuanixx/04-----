import { describe, expect, it } from "vitest";
import { JwtTokenProvider } from "./jwt-token-provider";

/**
 * 移植自 JwtTokenProviderTest（Java 侧 tests/java/common-module/.../JwtTokenProviderTest.java，
 * 该目录已随 Java 版删除，以下为其行为基线记录）。
 * 验证双令牌边界、设备声明和过期配置换算，防止 access/refresh 互用或共用密钥导致权限边界退化。
 */
describe("JwtTokenProvider", () => {
  const ACCESS_SECRET =
    "access-secret-0123456789abcdef-access-secret-0123456789abcdef";
  const REFRESH_SECRET =
    "refresh-secret-0123456789abcdef-refresh-secret-0123456789abcdef";

  // 测试点：双令牌应携带类型声明，refresh 保留设备信息且 access/refresh 不得互验。
  // 预置：分离密钥与有效期的 provider；步骤：签发两类令牌并交叉验证；
  // 预期：accessClaims.sub="42"、refreshClaims.sub="42"、设备回读 "browser-a"、
  // 过期换算 900 秒、用 refresh 冒充 access 验签被拒（权限边界不退化）。
  it("issues typed tokens and preserves refresh device", async () => {
    const provider = new JwtTokenProvider(
      ACCESS_SECRET,
      REFRESH_SECRET,
      900_000,
      604_800_000,
    );

    const access = await provider.generateAccessToken(42, "ADMIN");
    const refresh = await provider.generateRefreshToken(42, "browser-a");

    const accessClaims = await provider.validateAccessToken(access);
    expect(accessClaims.sub).toBe("42");

    const refreshClaims = await provider.validateRefreshToken(refresh);
    expect(refreshClaims.sub).toBe("42");
    expect(provider.getRefreshDeviceId(refreshClaims)).toBe("browser-a");
    expect(provider.getAccessExpirationSeconds()).toBe(900);

    await expect(provider.validateAccessToken(refresh)).rejects.toThrow();
  });

  // 测试点：access 与 refresh 共用同一密钥时构造应直接失败。
  // 预置：两个参数传入相同密钥；步骤：new JwtTokenProvider 并捕获异常；
  // 预期：错误文案 "JWT access and refresh secrets must be different"
  // （共用密钥会让 refresh 令牌可被 access 通道接受）。
  it("refuses shared signing secret", () => {
    expect(
      () =>
        new JwtTokenProvider(
          ACCESS_SECRET,
          ACCESS_SECRET,
          900_000,
          604_800_000,
        ),
    ).toThrowError("JWT access and refresh secrets must be different");
  });
});
