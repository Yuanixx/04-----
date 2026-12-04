/**
 * @file auth.service.ts
 * @brief 认证领域服务：口令校验、双令牌签发委托、轮换与撤销、公开资料聚合。
 * @description 锁纪律：密码校验不持有用户行锁（login 全程不触 findByIdForUpdate），只有签发/刷新进入短事务串行区——invocationCallOrder 有测试锁定。错误密码与邮箱不存在共用同一文案阻断账号枚举；rotate CAS 失败 401、BANNED 403 并 revokeAll；logout 按有无设备值区分单设备/全设备撤销。
 */
import { Injectable } from "@nestjs/common";
import bcrypt from "bcryptjs";
import { BusinessException } from "../../common/exceptions/business-exception";
import {
  type JwtClaims,
  JwtTokenProvider,
} from "../../security/jwt-token-provider";
import { RefreshTokenStore } from "../../security/refresh-token-store";
import type { User } from "../domain/user";
import { type AuthResponse, type UserProfile } from "../dto/auth-response";
import { type LoginRequest } from "../dto/login-request";
import { type RegisterRequest } from "../dto/register-request";
import {
  from as userProfileFrom,
  type UserProfileResponse,
} from "../dto/user-profile-response";
import { UserRepository } from "../repository/user.repository";
import { AuthSessionService } from "./auth-session.service";

/**
 * 认证与用户资料服务（移植自 Java AuthService.java）。
 * 密码由 bcrypt 单向编码；refresh token 以 (userId, deviceId) 为作用域存入 Redis。
 * 登录对不存在的邮箱和错误密码返回同一错误，避免暴露账号是否存在。
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly tokenProvider: JwtTokenProvider,
    private readonly refreshTokenStore: RefreshTokenStore,
    private readonly authSessionService: AuthSessionService,
  ) {}

  /**
   * 用户注册 — 邮箱查重、密码加密、生成令牌、写 Redis 白名单。
   * 邮箱已注册时抛出 CONFLICT；并发注册由 cc_user.email 唯一索引兜底，
   * 捕获 PG 23505 唯一约束冲突并转换为与查重一致的 CONFLICT 响应。
   */
  async register(request: RegisterRequest): Promise<AuthResponse> {
    if (await this.userRepository.existsByEmail(request.email)) {
      throw BusinessException.conflict("Email already registered");
    }

    const now = new Date();
    let user: User;
    try {
      user = await this.userRepository.insert({
        nickname: request.nickname,
        email: request.email,
        password: await bcrypt.hash(request.password, 10),
        gender: "UNKNOWN",
        role: "USER",
        status: "ACTIVE",
        created_at: now,
        updated_at: now,
      });
    } catch (err) {
      // 只有邮箱唯一索引才算「邮箱已注册」。主键/手机号等其它 23505 必须原样抛出：
      // 把 cc_user_pkey 冲突（典型来源是显式 ID 播种后序列没推进）伪装成重复邮箱，
      // 会让排障方向完全跑偏。
      const constraint = uniqueViolationConstraint(err);
      if (constraint === "" || constraint === EMAIL_UNIQUE_CONSTRAINT) {
        throw BusinessException.conflict("Email already registered");
      }
      throw err;
    }

    const deviceId = this.refreshTokenStore.canonicalDeviceId(null);
    const accessToken = await this.tokenProvider.generateAccessToken(
      user.id,
      user.role,
    );
    const refreshToken = await this.tokenProvider.generateRefreshToken(
      user.id,
      deviceId,
    );
    await this.refreshTokenStore.save(
      user.id,
      deviceId,
      refreshToken,
      this.tokenProvider.getRefreshExpirationMs(),
    );

    return this.buildAuthResponse(user, accessToken, refreshToken);
  }

  /**
   * 用户登录 — 邮箱查用户、密码校验、状态检查、生成令牌、写 Redis 白名单。
   * 密码校验在普通读查询外完成，只有通过认证后才进入 AuthSessionService 的短行锁事务。
   */
  async login(request: LoginRequest): Promise<AuthResponse> {
    const user = await this.userRepository.findByEmail(request.email);
    if (!user) {
      throw BusinessException.unauthorized("Invalid email or password");
    }
    if (!(await bcrypt.compare(request.password, user.password))) {
      throw BusinessException.unauthorized("Invalid email or password");
    }
    if (user.status === "BANNED") {
      throw BusinessException.forbidden("Account has been banned");
    }

    const session = await this.authSessionService.issueLogin(
      user.id,
      request.deviceId,
    );
    return this.buildAuthResponse(
      session.user,
      session.accessToken,
      session.refreshToken,
    );
  }

  /**
   * 刷新令牌。签名与账号状态校验通过后，以 compare-and-set 方式轮换 Redis 中的 refresh token；
   * 旧 token 只能成功使用一次。
   */
  async refreshToken(refreshToken: string): Promise<AuthResponse> {
    let claims: JwtClaims;
    let userId: number;
    try {
      claims = await this.tokenProvider.validateRefreshToken(refreshToken);
      userId = Number(claims.sub);
    } catch {
      throw BusinessException.unauthorized("Invalid refresh token");
    }
    if (!Number.isInteger(userId)) {
      throw BusinessException.unauthorized("Invalid refresh token");
    }

    const user = await this.userRepository.findByIdForUpdate(userId);
    if (!user) {
      throw BusinessException.unauthorized("User not found");
    }
    if (user.status !== "ACTIVE") {
      await this.refreshTokenStore.revokeAll(userId);
      throw BusinessException.forbidden("Account is not active");
    }

    const deviceId = this.refreshTokenStore.canonicalDeviceId(
      this.tokenProvider.getRefreshDeviceId(claims),
    );
    const newAccessToken = await this.tokenProvider.generateAccessToken(
      user.id,
      user.role,
    );
    const newRefreshToken = await this.tokenProvider.generateRefreshToken(
      user.id,
      deviceId,
    );
    const rotated = await this.refreshTokenStore.rotate(
      userId,
      deviceId,
      refreshToken,
      newRefreshToken,
      this.tokenProvider.getRefreshExpirationMs(),
    );
    if (!rotated) {
      throw BusinessException.unauthorized(
        "Refresh token has been revoked or already used",
      );
    }
    return this.buildAuthResponse(user, newAccessToken, newRefreshToken);
  }

  /**
   * 用户登出。指定设备时只撤销该设备；设备为空时撤销用户的全部 refresh token。
   */
  async logout(
    userId: number,
    deviceId: string | null | undefined,
  ): Promise<void> {
    if (deviceId == null || deviceId.trim() === "") {
      await this.refreshTokenStore.revokeAll(userId);
    } else {
      await this.refreshTokenStore.revoke(userId, deviceId);
    }
  }

  /**
   * 查询用户资料及可公开验证的内容/社交聚合统计；用户不存在时抛出 NOT_FOUND。
   */
  async getProfile(userId: number): Promise<UserProfileResponse> {
    const user = await this.userRepository.findById(userId);
    if (!user) {
      throw BusinessException.notFound("User not found");
    }
    return this.buildUserProfile(user);
  }

  /**
   * 更新用户资料 — 仅更新非 null 字段（nickname/bio/gender）。
   */
  async updateProfile(
    userId: number,
    nickname?: string | null,
    bio?: string | null,
    gender?: string | null,
  ): Promise<UserProfileResponse> {
    const user = await this.userRepository.findById(userId);
    if (!user) {
      throw BusinessException.notFound("User not found");
    }

    const patch: Record<string, unknown> = {};
    if (nickname != null) patch.nickname = nickname;
    if (bio != null) patch.bio = bio;
    if (gender != null) patch.gender = gender;
    // 与 JPA @PreUpdate 一致：任何字段变更时刷新更新时间；无变更不产生 UPDATE
    if (Object.keys(patch).length > 0) patch.updated_at = new Date();

    const updated =
      Object.keys(patch).length > 0
        ? await this.userRepository.update(user.id, patch)
        : user;
    return this.buildUserProfile(updated);
  }

  /** 聚合公开资料统计并映射为 DTO（对应 Java buildUserProfile + 四个标量子查询）。 */
  private async buildUserProfile(user: User): Promise<UserProfileResponse> {
    const stats = await this.userRepository.findProfileStats(user.id);
    return userProfileFrom(
      user,
      stats.noteCount,
      stats.followerCount,
      stats.followingCount,
      stats.likeReceivedCount,
    );
  }

  /** 从 User 实体提取简要信息组装 AuthResponse（对应 Java buildAuthResponse）。 */
  private buildAuthResponse(
    user: User,
    accessToken: string,
    refreshToken: string,
  ): AuthResponse {
    const profile: UserProfile = {
      id: user.id,
      nickname: user.nickname,
      avatarUrl: user.avatarUrl,
      bio: user.bio,
      role: user.role,
    };
    return {
      userId: user.id,
      accessToken,
      refreshToken,
      expiresIn: this.tokenProvider.getAccessExpirationSeconds(),
      profile,
    };
  }
}

/** cc_user.email 的唯一约束名；并发注册只会命中它。 */
const EMAIL_UNIQUE_CONSTRAINT = "cc_user_email_key";

/**
 * 判断 pg 驱动抛出的唯一约束冲突（SQLSTATE 23505），命中时返回约束名。
 *
 * <p>驱动不保证一定带 constraint 字段（不同版本/中间件会丢），因此命名为空串时
 * 调用方按「无法区分」处理；只有确认是其它约束名时才跳过邮箱冲突翻译。
 */
function uniqueViolationConstraint(err: unknown): string | null {
  const candidate = err as {
    code?: unknown;
    constraint?: unknown;
    driverError?: { code?: unknown; constraint?: unknown };
  };
  const violated =
    candidate?.code === "23505" || candidate?.driverError?.code === "23505";
  if (!violated) return null;
  const constraint = candidate?.constraint ?? candidate?.driverError?.constraint;
  return typeof constraint === "string" ? constraint : "";
}
