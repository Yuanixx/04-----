/**
 * @file refresh-token-request.ts
 * @brief 刷新令牌请求 DTO：refreshToken 必填。
 * @description 仅承载 refresh 令牌本体；轮换语义（旧令牌作废）由会话服务的 CAS 保证。
 */
import { IsOptional } from "class-validator";

/**
 * 刷新接口的请求体（移植自 Java AuthController.RefreshTokenRequest）。
 * 控制器拒绝空白值；令牌属于敏感凭据，不应写入日志。
 */
export class RefreshTokenRequest {
  /** 待轮换的刷新令牌；可选声明沿用 Java 契约，缺失/空白由控制器显式拒绝。 */
  @IsOptional()
  refreshToken?: string;
}
