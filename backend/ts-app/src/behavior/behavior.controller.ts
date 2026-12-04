/**
 * @file behavior.controller.ts
 * @brief 客户端行为上报端点：click/dwell/share 三类事实的唯一入口。
 * @description 必须登录：匿名行为无法归因到稳定用户，也无法参与训练；与曝光上报一致，
 * 同批事件重复只计 duplicate。互动类行为（点赞/收藏/评论）不走本端点。
 */
import { Body, Controller, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import type { ClientBehaviorResult } from "./behavior-report.service";
import { BehaviorReportService } from "./behavior-report.service";
import { BehaviorReportRequestDto } from "./dto/behavior-report.request";

/**
 * 行为上报控制器（路径前缀 /api/v1/behavior）。
 *
 * <p>不加 @Public()：全局鉴权守卫拦截匿名请求并返回 401，与 Feed 曝光端点一致。
 */
@Controller("api/v1/behavior")
export class BehaviorController {
  constructor(private readonly behaviorReport: BehaviorReportService) {}

  /**
   * 上报一批客户端行为事实。
   *
   * <p>只接受 click/dwell/share：点赞、收藏、评论必须走对应领域端点，由服务端在事务
   * 提交后产出事实，客户端无法伪造。服务端复核笔记可见性并按 (user_id, event_id)
   * 幂等，重复上报返回 duplicate 而非新增行。
   *
   * @param req 已由鉴权守卫注入 authUser 的请求
   * @param body 1..50 条行为事件
   * @returns accepted/duplicate/rejected 计数
   */
  @Post("events")
  report(
    @Req() req: Request & { authUser?: { id: number } },
    @Body() body: BehaviorReportRequestDto,
  ): Promise<ClientBehaviorResult> {
    return this.behaviorReport.report(req.authUser!.id, body.events);
  }
}
