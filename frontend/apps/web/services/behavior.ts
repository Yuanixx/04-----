/**
 * @file behavior.ts
 * @brief 客户端行为上报：click / dwell / share 三类事实的批量接口。
 * @description 点赞、收藏、评论不走本接口——它们由领域端点落库并产出事实；
 * 这里只上报只有浏览器能观测到的行为。eventId 由客户端固定生成，服务端幂等去重。
 */
import { api } from "./api";

/** 允许客户端直报的行为类型。 */
export type ClientBehaviorType = "click" | "dwell" | "share";

/** 一条客户端行为事实；type=dwell 时必须带 dwellMs。 */
export interface BehaviorEventPayload {
  eventId: string;
  noteId: number;
  type: ClientBehaviorType;
  sessionId: string;
  dwellMs?: number;
}

/** 上报结果：accepted 是真正新增行数，duplicate 是幂等命中，rejected 是不合法/不可见。 */
export interface BehaviorReportResult {
  accepted: number;
  duplicate: number;
  rejected: number;
}

export const behaviorService = {
  // 客户端行为上报：只在登录且拿到 Feed 会话后调用。
  report: (events: BehaviorEventPayload[]) =>
    api.post<BehaviorReportResult>("/behavior/events", { events }),
};
