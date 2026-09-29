/**
 * @file user.controller.ts
 * @brief 用户 HTTP 控制器：资料查看与编辑端点。
 * @description 公开资料走聚合统计投影；编辑经 update-profile DTO 校验后委托服务层。
 */
import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../../common/decorators/public.decorator";
import { UpdateProfileQuery } from "../dto/update-profile-query.dto";
import { type UserProfileResponse } from "../dto/user-profile-response";
import { AuthService } from "../service/auth.service";

/**
 * 用户资料接口（移植自 Java AuthController.java 中的 UserController）。
 * GET 查询公开；PUT /me 依赖 JWT 主体并要求认证，userId 取自 SecurityContext，避免水平越权。
 */
@Controller("api/v1/users")
export class UserController {
  constructor(private readonly authService: AuthService) {}

  /** 查询用户资料 — GET /api/v1/users/{id}（公开访问） */
  @Get(":id")
  @Public()
  async getProfile(
    @Param("id", ParseIntPipe) id: number,
  ): Promise<UserProfileResponse> {
    return this.authService.getProfile(id);
  }

  /** 兼容前端 /users/{id}/profile 路径，与主资料接口共享同一公开查询语义 */
  @Get(":id/profile")
  @Public()
  async getProfileAlias(
    @Param("id", ParseIntPipe) id: number,
  ): Promise<UserProfileResponse> {
    return this.authService.getProfile(id);
  }

  /** 更新当前用户资料 — PUT /api/v1/users/me（需认证），query 参数 nickname/bio/gender 可空 */
  @Put("me")
  async updateProfile(
    @Req() req: Request,
    @Query() query: UpdateProfileQuery,
  ): Promise<UserProfileResponse> {
    return this.authService.updateProfile(
      req.authUser!.id,
      query.nickname,
      query.bio,
      query.gender,
    );
  }
}
