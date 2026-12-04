/**
 * @file exposure-report.request.ts
 * @brief 客户端可视曝光上报请求 DTO：批量事件结构与单事件字段约束。
 * @description 只有卡片真正进入可视区才允许上报；一次最多 50 条，eventId 由客户端生成
 * 并用于服务端幂等。校验失败由全局 ValidationPipe 返回 400 + VALIDATION_FAILED。
 */
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

/** 单批上报上限：与后端一次 INSERT 的行数上限同量级，也限制了刷量成本。 */
export const MAX_EXPOSURE_BATCH = 50;

/** 页内下标上限：Feed 页大小上限为 50，留出余量但拒绝明显异常值。 */
const MAX_POSITION = 5_000;

/** 单条曝光的停留上限（24 小时），拒绝把毫秒当秒传这类量纲错误。 */
const MAX_DWELL_MS = 86_400_000;

/**
 * 一条客户端可视曝光。
 *
 * <p>eventId 必须由客户端在「卡片首次进入可视区」时生成并保持不变：
 * 重试、离线补发都用同一个 id，服务端按 (user_id, event_id) 去重。
 */
export class ExposureEventDto {
  /** 客户端事件 ID：8-64 位安全字符，建议 `${sessionId}:${noteId}`。 */
  @IsString({ message: "eventId is required" })
  @Matches(/^[A-Za-z0-9_.:-]{8,64}$/, {
    message: "eventId must be 8-64 chars of [A-Za-z0-9_.:-]",
  })
  eventId!: string;

  /** 被曝光笔记 ID。 */
  @Type(() => Number)
  @IsInt({ message: "noteId must be an integer" })
  @Min(1, { message: "noteId must be positive" })
  noteId!: number;

  /** 来自 Feed 会话的 ID；仅作分组与归因键，不作为鉴权依据。 */
  @IsString({ message: "sessionId is required" })
  @MaxLength(64, { message: "sessionId must be at most 64 characters" })
  @Matches(/\S/, { message: "sessionId is required" })
  sessionId!: string;

  /** 页内下标（0 起），与后端 PAGE 行口径一致。 */
  @Type(() => Number)
  @IsInt({ message: "position must be an integer" })
  @Min(0, { message: "position must be non-negative" })
  @Max(MAX_POSITION, { message: "position is too large" })
  position: number = 0;

  /** 可视区内累计停留毫秒；可选，缺省 0。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "dwellMs must be an integer" })
  @Min(0, { message: "dwellMs must be non-negative" })
  @Max(MAX_DWELL_MS, { message: "dwellMs is too large" })
  dwellMs?: number | null;

  /** 上报时刻可见面积占比 0..1；可选。 */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: "visibleRatio must be a number" })
  @Min(0, { message: "visibleRatio must be within [0,1]" })
  @Max(1, { message: "visibleRatio must be within [0,1]" })
  visibleRatio?: number | null;
}

/** 批量曝光上报请求体。 */
export class ExposureReportRequestDto {
  /** 本批曝光事件，1..MAX_EXPOSURE_BATCH 条；超出上限整批拒绝，不做静默截断。 */
  @IsArray({ message: "events must be an array" })
  @ArrayMinSize(1, { message: "events must not be empty" })
  @ArrayMaxSize(MAX_EXPOSURE_BATCH, {
    message: `events must contain at most ${MAX_EXPOSURE_BATCH} items`,
  })
  @ValidateNested({ each: true })
  @Type(() => ExposureEventDto)
  events!: ExposureEventDto[];
}
