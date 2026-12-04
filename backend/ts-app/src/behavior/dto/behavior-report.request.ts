/**
 * @file behavior-report.request.ts
 * @brief 客户端行为上报 DTO：点击/停留/分享三类事实的批量结构与字段约束。
 * @description 只有客户端能观测到的行为才走本端点；like/collect/comment 必须继续走
 * 对应领域端点，由服务端在事务提交后产出，避免客户端伪造互动。
 */
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

/** 单批上报上限：与一次 INSERT 的行数上限一致，也限制刷量成本。 */
export const MAX_BEHAVIOR_BATCH = 50;

/** 允许客户端直报的行为类型；互动类（like/collect/comment）不在此列。 */
export const CLIENT_BEHAVIOR_TYPES = ["click", "dwell", "share"] as const;

/** 单条停留上限（30 分钟），拒绝把秒/毫秒量纲搞混的输入。 */
export const MAX_CLIENT_DWELL_MS = 1_800_000;

/** 一条客户端行为事实。eventId 在重试与补发时必须保持不变。 */
export class BehaviorEventDto {
  /** 客户端事件 ID：8-64 位安全字符，建议 `${sessionId}:${noteId}:${type}`。 */
  @IsString({ message: "eventId is required" })
  @Matches(/^[A-Za-z0-9_.:-]{8,64}$/, {
    message: "eventId must be 8-64 chars of [A-Za-z0-9_.:-]",
  })
  eventId!: string;

  /** 行为发生的笔记 ID。 */
  @Type(() => Number)
  @IsInt({ message: "noteId must be an integer" })
  @Min(1, { message: "noteId must be positive" })
  noteId!: number;

  /** click / dwell / share；其它类型一律 400。 */
  @IsString({ message: "type is required" })
  @IsIn(CLIENT_BEHAVIOR_TYPES, {
    message: "type must be one of click,dwell,share",
  })
  type!: string;

  /** 来源会话 ID；可选，写入 request_id 供分组排查。 */
  @IsOptional()
  @IsString({ message: "sessionId must be a string" })
  @MaxLength(64, { message: "sessionId must be at most 64 characters" })
  sessionId?: string | null;

  /** 停留毫秒；type=dwell 时必填且必须为正数，其它类型忽略。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "dwellMs must be an integer" })
  @Min(0, { message: "dwellMs must be non-negative" })
  @Max(MAX_CLIENT_DWELL_MS, { message: "dwellMs is too large" })
  dwellMs?: number | null;
}

/** 批量客户端行为上报请求体。 */
export class BehaviorReportRequestDto {
  /** 本批行为事件，1..MAX_BEHAVIOR_BATCH 条；超出整批拒绝，不做静默截断。 */
  @IsArray({ message: "events must be an array" })
  @ArrayMinSize(1, { message: "events must not be empty" })
  @ArrayMaxSize(MAX_BEHAVIOR_BATCH, {
    message: `events must contain at most ${MAX_BEHAVIOR_BATCH} items`,
  })
  @ValidateNested({ each: true })
  @Type(() => BehaviorEventDto)
  events!: BehaviorEventDto[];
}
