/**
 * @file feed.controller.ts
 * @brief 信息流 HTTP 控制器：会话创建与首页 Feed 获取端点。
 * @description 暴露 /api/v1/feed 相关路由；匿名请求 userId=null 直通服务层（规范化为 0）。pageSize 契约校验在服务层入口完成，越界 400 且零依赖调用。
 */
import { Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { Public } from "../../common/decorators/public.decorator";
import type { FeedResponse } from "../service/feed.service";
import { FeedService } from "../service/feed.service";

/**
 * Feed 控制器（对应 Java FeedController）：创建 session、读取分页、刷新和查询 session 状态。
 * Java 端点无 PreAuthorize 但注入 @AuthenticationPrincipal（匿名允许），TS 侧用 @Public() +
 * req.authUser?.id ?? null 保持同样的匿名可用语义。
 */
@Controller("api/v1/feed")
export class FeedController {
  constructor(private readonly feedService: FeedService) {}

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

  /** 查 session 还有效没，过期或不存在返回 valid=false。 */
  @Get("session/:sessionId/status")
  @Public()
  async sessionStatus(
    @Param("sessionId") sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.feedService.getSessionStatus(sessionId);
  }
}
