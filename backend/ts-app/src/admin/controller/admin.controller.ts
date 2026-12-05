/**
 * @file admin.controller.ts
 * @brief 管理后台聚合门面控制器，统一挂载 /admin 前缀与 ADMIN 角色守卫。
 * @description 本控制器是 admin 模块的 HTTP 入口，把配置、审核、仪表盘、实验、用户管理等子服务的端点按 Java 基线路径 1:1 暴露。所有方法委托给 AdminService 门面而非直接写 SQL；类级 @Roles('ADMIN') 保证除显式 @Public 外全部需要管理员身份。响应由全局 TransformInterceptor 包裹为 ApiResponse 结构，控制器只返回裸 data。
 */
import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiMessage } from "../../common/decorators/api-message.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { AdminUserDetailResponse } from "../dto/admin-user-detail.response";
import type { AdminUserPageResponse } from "../dto/admin-user-page.response";
import type { OutboxStats } from "../service/admin-outbox.service";
import { AdminUserStatusRequest } from "../dto/admin-user-status.request";
import { AdminUserUpdateRequest } from "../dto/admin-user-update.request";
import type { UserPersonaResponse } from "../dto/user-persona.response";
import { AdminService } from "../service/admin.service";

/**
 * 后台管理控制器（对应 Java AdminController）。
 * /api/v1/admin/** 同时受 JWT 认证和类级 @Roles('ADMIN') 限制。
 * 控制器只做参数转发；事务和外部副作用由具体 service 方法定义。
 */
@Controller("api/v1/admin")
@Roles("ADMIN")
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  /** 从 JWT 守卫写入的 authUser 取管理员 ID；守卫缺失时按未认证处理，避免非空断言。 */
  private requireAdminId(req: Request): number {
    const id = req.authUser?.id;
    if (id == null) {
      throw BusinessException.unauthorized("Authentication required");
    }
    return id;
  }

  /** 仪表盘概览：Redis 当日指标 + PostgreSQL 近 30 天发文用户数（响应字段名为 mau）。 */
  @Get("dashboard/overview")
  dashboard(): Promise<Record<string, unknown>> {
    return this.adminService.getDashboard();
  }

  /** 读全量推荐配置（recall/ranking 参数等），从 Redis hash 读。 */
  @Get("config")
  getConfig(): Promise<Record<string, unknown>> {
    return this.adminService.getConfig();
  }

  /** 当前推荐配置的单调版本号。 */
  @Get("config/version")
  async getConfigVersion(): Promise<Record<string, number>> {
    return { version: await this.adminService.getCurrentConfigVersion() };
  }

  /** 有界分页读取推荐配置审计历史，最新版本优先。 */
  @Get("config/history")
  getConfigHistory(
    @Query("page") page = 0,
    @Query("size") size = 20,
  ): Promise<Record<string, unknown>> {
    return this.adminService.getConfigHistory(Number(page), Number(size));
  }

  /** 覆盖 Redis 配置并尝试写入新版本历史；两种存储不在同一事务中。 */
  @Put("config")
  @ApiMessage("Config updated")
  async updateConfig(@Body() config: Record<string, unknown>): Promise<void> {
    await this.adminService.updateConfig(config);
  }

  /** 把配置回滚到指定版本，从 config_history 读快照覆盖当前态。 */
  @Post("config/rollback/:version")
  @ApiMessage("Config rolled back")
  async rollbackConfig(
    @Param("version", ParseIntPipe) version: number,
  ): Promise<void> {
    await this.adminService.rollbackConfig(version);
  }

  /** 审核队列统计：DB 待审数 + 今日已审数 + 实时队列长度。 */
  @Get("audit/queue/stats")
  getAuditStats(): Promise<Record<string, unknown>> {
    return this.adminService.getAuditQueue();
  }

  /** 创建一个 AB 实验，返回随机生成的 expId。 */
  @Post("ab/experiment")
  createExperiment(@Body() config: Record<string, unknown>): Promise<string> {
    return this.adminService.createExperiment(config);
  }

  /** 列出所有实验，扫 Redis 里 rec:ab:experiment:* 的 key 回填元数据。 */
  @Get("ab/experiments")
  listExperiments(): Promise<Record<string, string>[]> {
    return this.adminService.listExperiments();
  }

  /**
   * 诊断：查询某用户在指定实验中的分桶结果（只读，不写 Redis）。
   * 运营排查「这个用户为什么没进候选组」以及回滚后「流量是否真的收回对照组」都依赖它。
   */
  @Get("ab/experiments/:id/assign")
  assignExperiment(
    @Param("id") id: string,
    @Query("userId") userId: string,
  ): Promise<string> {
    return this.adminService.assignExperiment(id, Number(userId));
  }

  /** 搜索事件 outbox 的积压统计：各状态计数与最近失败明细。 */
  @Get("outbox/stats")
  getOutboxStats(): Promise<OutboxStats> {
    return this.adminService.getOutboxStats();
  }

  /** 重投单条失败事件；返回重置行数，0 表示该 id 不存在或不在 FAILED 状态。 */
  @Post("outbox/:id/retry")
  @ApiMessage("事件已重新入队")
  retryOutboxEvent(@Param("id", ParseIntPipe) id: number): Promise<number> {
    return this.adminService.retryOutboxEvent(id);
  }

  /** 批量重投最早的失败事件（默认上限 100），返回重置行数。 */
  @Post("outbox/retry-failed")
  @ApiMessage("失败事件已批量重新入队")
  retryFailedOutboxEvents(@Query("limit") limit?: string): Promise<number> {
    return this.adminService.retryFailedOutboxEvents(
      limit == null || limit === "" ? undefined : Number(limit),
    );
  }

  /**
   * 清理已投递且超过保留期的事件（默认 7 天）。
   * 只删 PUBLISHED：PENDING 还在等投递、FAILED 是排障证据。
   */
  @Post("outbox/purge")
  @ApiMessage("已投递事件已清理")
  purgePublishedOutboxEvents(
    @Query("olderThanDays") olderThanDays?: string,
  ): Promise<number> {
    return this.adminService.purgePublishedOutboxEvents(
      olderThanDays == null || olderThanDays === ""
        ? undefined
        : Number(olderThanDays),
    );
  }

  /** 分页查审核任务，可按 status 过滤，按创建时间倒序。 */
  @Get("audit/tasks")
  getAuditTasks(
    @Query("page") page = 0,
    @Query("size") size = 20,
    @Query("status") status?: string,
  ): Promise<Record<string, unknown>> {
    return this.adminService.getAuditTasks(Number(page), Number(size), status);
  }

  /** 审核单条任务；reviewerId 从 JWT 取，body 带 decision（approve/reject）和备注。 */
  @Post("audit/tasks/:id/review")
  @ApiMessage("Reviewed")
  async reviewAuditTask(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
    @Body() body: Record<string, string>,
  ): Promise<void> {
    await this.adminService.reviewAuditTask(
      id,
      this.requireAdminId(req),
      body.decision,
      body.comment,
    );
  }

  /** 分页查用户，支持关键词、状态和角色筛选，并返回内容、社交及活跃聚合。 */
  @Get("users")
  getUsers(
    @Query("page") page = 0,
    @Query("size") size = 20,
    @Query("status") status?: string,
    @Query("role") role?: string,
    @Query("keyword") keyword?: string,
  ): Promise<AdminUserPageResponse> {
    return this.adminService.getUsers(
      Number(page),
      Number(size),
      status,
      role,
      keyword,
    );
  }

  /** 管理员查看单个用户的脱敏资料、内容/社交计数和最近活跃时间；不存在时返回 404。 */
  @Get("users/:id")
  getUser(
    @Param("id", ParseIntPipe) id: number,
  ): Promise<AdminUserDetailResponse> {
    return this.adminService.getUser(id);
  }

  /** 返回指定 7..90 天时间窗内的行为趋势、事件/分类分布和在线兴趣标签。 */
  @Get("users/:id/persona")
  getUserPersona(
    @Param("id", ParseIntPipe) id: number,
    @Query("days") days = 14,
  ): Promise<UserPersonaResponse> {
    return this.adminService.getUserPersona(id, Number(days));
  }

  /** 管理员部分更新用户公开资料和角色；null 字段保持原值。 */
  @Put("users/:id")
  @ApiMessage("Updated")
  updateUser(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
    @Body() request: AdminUserUpdateRequest,
  ): Promise<AdminUserDetailResponse> {
    return this.adminService.updateUser(this.requireAdminId(req), id, request);
  }

  /** 改用户状态（仅 ACTIVE/BANNED）；BANNED 时撤销 refresh token。 */
  @Post("users/:id/status")
  @ApiMessage("Updated")
  async updateUserStatus(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
    @Body() request: AdminUserStatusRequest,
  ): Promise<void> {
    await this.adminService.updateUserStatus(
      this.requireAdminId(req),
      id,
      request.status,
    );
  }

  /** 分页查笔记，带作者名，可按 status 过滤。 */
  @Get("notes")
  getNotes(
    @Query("page") page = 0,
    @Query("size") size = 20,
    @Query("status") status?: string,
  ): Promise<Record<string, unknown>> {
    return this.adminService.getNotes(Number(page), Number(size), status);
  }

  /** 改笔记状态，并尽力发送状态事件；数据库提交与 Kafka/ES 更新不构成原子操作。 */
  @Post("notes/:id/status")
  @ApiMessage("Updated")
  async updateNoteStatus(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: Record<string, string>,
  ): Promise<void> {
    await this.adminService.updateNoteStatus(id, body.status);
  }
}
