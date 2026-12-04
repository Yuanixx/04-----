/**
 * @file feed.controller.ts
 * @brief 信息流 HTTP 控制器：会话创建、首页 Feed、下拉刷新与客户端可视曝光上报。
 * @description 暴露 /api/v1/feed 相关路由；匿名请求 userId=null 直通服务层（规范化为 0）。pageSize 契约校验在服务层入口完成，越界 400 且零依赖调用。曝光上报是唯一必须登录的端点：没有稳定身份就无法归因。
 */
import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../../common/decorators/public.decorator";
import {
  type ClientExposureResult,
  ExposureLoggerService,
} from "../../recommend/exposure/exposure-logger.service";
import { ExposureReportRequestDto } from "../dto/exposure-report.request";
import type { FeedResponse } from "../service/feed.service";
import { FeedService } from "../service/feed.service";

/**
 * Feed 控制器（对应 Java FeedController）：创建 session、读取分页、刷新和查询 session 状态。
 * Java 端点无 PreAuthorize 但注入 @AuthenticationPrincipal（匿名允许），TS 侧用 @Public() +
 * req.authUser?.id ?? null 保持同样的匿名可用语义。
 */
@Controller("api/v1/feed")
export class FeedController {
  constructor(
    private readonly feedService: FeedService,
    private readonly exposureLogger: ExposureLoggerService,
  ) {}

  /** 创建 Feed Session，返回 sessionId 和过期时间。客户端拿 sessionId 后续拉取用。 */
  @Post("session")
  @Public()
  async createSession(@Req() req: Request): Promise<{
    sessionId: string;
    expiresAt: number;
    userId: number;
  }> {
    return this.feedService.createSession(req.authUser?.id ?? null);
  }

  /**
   * 拉取一页 Feed。sessionId 必传，cursor 不传时从 0 开始；非法或负数 cursor 返回 400，
   * pageSize 默认 20。返回 items + nextCursor + hasMore + 各路召回统计 + 各阶段耗时。
   */
  @Get()
  @Public()
  async getFeed(
    @Req() req: Request,
    @Query("sessionId") sessionId?: string,
    @Query("cursor") cursor?: string,
    @Query("pageSize") pageSize?: string,
  ): Promise<FeedResponse> {
    return this.feedService.getFeed(
      req.authUser?.id ?? null,
      sessionId ?? null,
      cursor ?? null,
      pageSize !== undefined ? Number(pageSize) : 20,
    );
  }

  /** 下拉刷新：清掉已看记录从头拉一页，保留原 sessionId。 */
  @Post("refresh")
  @Public()
  async refreshFeed(
    @Req() req: Request,
    @Query("sessionId") sessionId?: string,
  ): Promise<FeedResponse> {
    return this.feedService.refreshFeed(
      req.authUser?.id ?? null,
      sessionId ?? null,
    );
  }

  /**
   * 上报一批客户端可视曝光。
   *
   * <p>只在卡片真正进入可视区后由前端调用；本端点不加 @Public()，未登录直接 401。
   * 幂等由服务端 (user_id, event_id) 唯一约束保证：重复上报返回 duplicate 而不是新增行，
   * 因此客户端可以安全重试。响应不回显原始事件，避免把用户行为数据放大到日志里。
   */
  @Post("exposure")
  async reportExposure(
    @Req() req: Request,
    @Body() body: ExposureReportRequestDto,
  ): Promise<ClientExposureResult> {
    return this.exposureLogger.logClientEvents(req.authUser!.id, body.events);
  }

  /** 查 session 还有效没，过期或不存在返回 valid=false。 */
  @Get("session/:sessionId/status")
  @Public()
  async sessionStatus(
    @Param("sessionId") sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.feedService.getSessionStatus(sessionId);
  }
}
