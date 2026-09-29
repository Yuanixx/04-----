/**
 * @file jwt-token-provider.ts
 * @brief 双令牌提供器：access/refresh 的 HS256 签发、验签与设备声明。
 * @description 两类令牌携带 token_type 声明且密钥必须不同（构造期 fail-fast），互验即拒——权限边界不退化。refresh 携带 device_id 供会话隔离；validateRefreshToken/getRefreshDeviceId/过期换算构成会话服务的依赖面。
 */
import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

const TOKEN_TYPE_CLAIM = "token_type";
const DEVICE_ID_CLAIM = "device_id";
const ACCESS_TOKEN_TYPE = "access";
const REFRESH_TOKEN_TYPE = "refresh";
/** 未显式传设备 ID 时的默认值：同一用户多端登录共享同一 refresh 会话。 */
export const DEFAULT_DEVICE_ID = "default";

/** JWT 载荷声明；sub 为用户 ID 字符串，role 仅出现在 access token。 */
export interface JwtClaims {
  sub: string;
  role?: string;
  token_type: string;
  device_id?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}

/** token 过期、类型不匹配或签名非法时统一抛出，由调用方映射为 401。 */
export class JwtTokenExpiredError extends Error {}

/**
 * JWT 令牌生成与校验，管理 access / refresh 双令牌生命周期。
 * 与 Java JwtTokenProvider 对齐：两把独立 HS256 密钥、token_type 声明区分、
 * refresh token 携带随机 jti 与 device_id、校验时强制 token_type 匹配。
 */
export class JwtTokenProvider {
  private readonly accessKey: Uint8Array;
  private readonly refreshKey: Uint8Array;
  private readonly accessExpiration: number;
  private readonly refreshExpiration: number;

  constructor(
    accessSecret: string,
    refreshSecret: string,
    accessExpiration: number,
    refreshExpiration: number,
  ) {
    if (!accessSecret || !refreshSecret) {
      throw new Error("JWT secrets must be configured");
    }
    if (accessSecret === refreshSecret) {
      throw new Error("JWT access and refresh secrets must be different");
    }
    this.accessKey = new TextEncoder().encode(accessSecret);
    this.refreshKey = new TextEncoder().encode(refreshSecret);
    this.accessExpiration = accessExpiration;
    this.refreshExpiration = refreshExpiration;
  }

  /** 签发 access token：短时效、含 role，无 jti（不参与服务端会话管理）。 */
  async generateAccessToken(userId: number, role: string): Promise<string> {
    const now = Date.now();
    return new SignJWT({ role, [TOKEN_TYPE_CLAIM]: ACCESS_TOKEN_TYPE })
      .setSubject(String(userId))
      .setIssuedAt(Math.floor(now / 1000))
      .setExpirationTime(Math.floor((now + this.accessExpiration) / 1000))
      .setProtectedHeader({ alg: "HS256" })
      .sign(this.accessKey);
  }

  /**
   * 签发 refresh token：长时效、携带随机 jti 与 device_id。
   * jti 是 RefreshTokenStore 轮换/撤销的句柄；device_id 决定同设备互踢粒度。
   */
  async generateRefreshToken(
    userId: number,
    deviceId = DEFAULT_DEVICE_ID,
  ): Promise<string> {
    const now = Date.now();
    return new SignJWT({
      [TOKEN_TYPE_CLAIM]: REFRESH_TOKEN_TYPE,
      [DEVICE_ID_CLAIM]: deviceId,
    })
      .setSubject(String(userId))
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(now / 1000))
      .setExpirationTime(Math.floor((now + this.refreshExpiration) / 1000))
      .setProtectedHeader({ alg: "HS256" })
      .sign(this.refreshKey);
  }

  /** 用 access 密钥验签并强制 token_type=access；refresh token 混用会在此被拒。 */
  async validateAccessToken(token: string): Promise<JwtClaims> {
    const { payload } = await jwtVerify(token, this.accessKey, {
      algorithms: ["HS256"],
    });
    this.requireTokenType(payload.token_type, ACCESS_TOKEN_TYPE);
    return payload as unknown as JwtClaims;
  }

  /** 用 refresh 密钥验签并强制 token_type=refresh；仅验签，不查撤销状态（由 RefreshTokenStore 负责）。 */
  async validateRefreshToken(token: string): Promise<JwtClaims> {
    const { payload } = await jwtVerify(token, this.refreshKey, {
      algorithms: ["HS256"],
    });
    this.requireTokenType(payload.token_type, REFRESH_TOKEN_TYPE);
    return payload as unknown as JwtClaims;
  }

  getRefreshDeviceId(claims: JwtClaims): string | null {
    return claims.device_id ?? null;
  }

  getAccessExpirationSeconds(): number {
    return Math.floor(this.accessExpiration / 1000);
  }

  getRefreshExpirationMs(): number {
    return this.refreshExpiration;
  }

  private requireTokenType(actual: unknown, expected: string): void {
    if (actual !== expected) {
      throw new JwtTokenExpiredError("Unexpected JWT token type");
    }
  }
}
