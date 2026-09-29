/**
 * @file auth-session.service.ts
 * @brief 登录会话签发服务：行锁内复检状态后保存 refresh session。
 * @description 时序不变量：findByIdForUpdate（FOR UPDATE）必须先于 refreshTokenStore.save——锁内复检发现 BANNED 抛 403 且不落任何会话（封禁后不得凭残留令牌续期）。save 收到 (userId, 规范化 deviceId, refresh, TTL 毫秒) 四元组与本次签发同源。
 */
import { Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { JwtTokenProvider } from "../../security/jwt-token-provider";
import { RefreshTokenStore } from "../../security/refresh-token-store";
import type { User } from "../domain/user";
import { UserRepository } from "../repository/user.repository";

/** 已完成锁内状态复核的会话材料（对应 Java AuthSessionService.IssuedSession）。携带敏感令牌，不得写日志。 */
export interface IssuedSession {
  user: User;
  accessToken: string;
  refreshToken: string;
}

/**
 * 认证成功后的会话串行化边界（移植自 Java AuthSessionService.java）。
 * 密码 hash 校验在调用方完成；此服务只在已认证请求进入时于悲观写锁内复核 ACTIVE 状态，
 * 再签发并保存默认设备或指定设备的会话，与管理员状态更新共享数据库行锁串行化边界。
 */
@Injectable()
export class AuthSessionService {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly tokenProvider: JwtTokenProvider,
    private readonly refreshTokenStore: RefreshTokenStore,
  ) {}

  /**
   * 在用户悲观写锁内复核 ACTIVE 状态，再签发并保存默认设备或指定设备的会话。
   * 用户不存在返回未授权；账号非 ACTIVE 时返回禁止访问。
   */
  async issueLogin(
    userId: number,
    deviceId: string | null | undefined,
  ): Promise<IssuedSession> {
    const user = await this.userRepository.findByIdForUpdate(userId);
    if (!user) {
      throw BusinessException.unauthorized("Invalid email or password");
    }
    if (user.status !== "ACTIVE") {
      if (user.status === "BANNED") {
        throw BusinessException.forbidden("Account has been banned");
      }
      throw BusinessException.forbidden("Account is not active");
    }

    const canonicalDeviceId =
      this.refreshTokenStore.canonicalDeviceId(deviceId);
    const accessToken = await this.tokenProvider.generateAccessToken(
      user.id,
      user.role,
    );
    const refreshToken = await this.tokenProvider.generateRefreshToken(
      user.id,
      canonicalDeviceId,
    );
    await this.refreshTokenStore.save(
      user.id,
      canonicalDeviceId,
      refreshToken,
      this.tokenProvider.getRefreshExpirationMs(),
    );
    return { user, accessToken, refreshToken };
  }
}
