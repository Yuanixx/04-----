/**
 * @file auth.controller.ts
 * @brief 认证 HTTP 控制器：注册/登录/刷新/登出/资料端点。
 * @description 路径与 Java AuthController 1:1；@Public 标注注册登录刷新，登出与资料需登录态。响应经 AuthService 组装双令牌与用户投影。
 */
import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiMessage } from "../../common/decorators/api-message.decorator";
import { Public } from "../../common/decorators/public.decorator";
import { BusinessException } from "../../common/exceptions/business-exception";
import { type AuthResponse } from "../dto/auth-response";
import { LoginRequest } from "../dto/login-request";
import { RefreshTokenRequest } from "../dto/refresh-token-request";
import { RegisterRequest } from "../dto/register-request";
import { AuthService } from "../service/auth.service";

/**
 * 认证 HTTP 接口（移植自 Java AuthController.java 中的 AuthController）。
 * 注册、登录和刷新公开访问；登出要求已认证主体，按设备级或全部撤销 refresh token。
 */
@Controller("api/v1/auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /** 用户注册 — POST /api/v1/auth/register，HTTP 201 */
  @Post("register")
  @Public()
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() request: RegisterRequest): Promise<AuthResponse> {
    return this.authService.register(request);
  }

  /** 用户登录 — POST /api/v1/auth/login */
  @Post("login")
  @Public()
  async login(@Body() request: LoginRequest): Promise<AuthResponse> {
    return this.authService.login(request);
  }

  /** 刷新令牌 — POST /api/v1/auth/refresh；旧 refresh token 经 Redis 原子轮换后失效 */
  @Post("refresh")
  @Public()
  async refresh(@Body() body: RefreshTokenRequest): Promise<AuthResponse> {
    if (!body?.refreshToken || body.refreshToken.trim() === "") {
      throw BusinessException.badRequest("refreshToken is required");
    }
    return this.authService.refreshToken(body.refreshToken.trim());
  }

  /** 用户登出 — POST /api/v1/auth/logout；deviceId 可空，空则撤销全部设备 */
  @Post("logout")
  @ApiMessage("Logged out")
  async logout(
    @Req() req: Request,
    @Query("deviceId") deviceId?: string,
  ): Promise<void> {
    await this.authService.logout(req.authUser!.id, deviceId);
  }
}
