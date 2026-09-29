/**
 * @file note-list.query.ts
 * @brief 笔记列表查询参数 DTO：分页与可选筛选的校验声明。
 * @description page/size 约束与全局分页契约一致；可选筛选字段缺省时不进入 SQL 条件。
 */
import { Type } from "class-transformer";
import { IsInt, IsOptional } from "class-validator";

/**
 * 用户笔记列表查询参数（对应 Java GET /api/v1/notes 的 @RequestParam）。
 * userId 必填；page 默认 0、size 默认 20，语义与 Java PageRequest.of(page, size) 一致。
 */
export class NoteListQueryDto {
  // query 参数原始是字符串，先 @Type 转数字再做 IsInt 校验，否则 "1.5" 之类会被放过
  /** 目标作者的用户 ID，必填；列表按它过滤笔记归属。 */
  @Type(() => Number)
  @IsInt({ message: "userId must be an integer" })
  userId!: number;

  /** 页码，从 0 起，缺省 0；与 Java PageRequest.of(page, size) 页语义一致。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "page must be an integer" })
  page: number = 0;

  /** 每页条数，缺省 20；原样透传为 SQL limit，不在此层做上限截断。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "size must be an integer" })
  size: number = 20;
}
