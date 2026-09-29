/**
 * @file search-query.dto.ts
 * @brief 搜索请求 Query DTO：关键词、类型、分页校验。
 * @description page/size 约束先于副作用校验（size 上限与 Java 一致）；keyword 必填非空白。
 */
import { Type } from "class-transformer";
import { IsInt, IsOptional, IsString } from "class-validator";

/**
 * 搜索分页请求参数，对应 Java @RequestParam q/type/page/size。
 * q 缺失或空白在服务层抛 400 "Query is required"（与 Java BusinessException 一致）；
 * 非法分页在 Redis/ES/DB 副作用之前由服务层校验。
 */
export class SearchQueryDto {
  /** 查询词必填：缺失或非字符串时全局 pipe 返回 400 VALIDATION_FAILED，消息与 Java 注解一致。 */
  @IsString({ message: "Query is required" })
  q!: string;

  /** 搜索类型（预留扩展位，当前仅支持 note）；缺省 "note"，与 Java 默认值一致。 */
  @IsOptional()
  @IsString()
  type: string = "note";

  /** 页码从 0 开始；@Type(Number) 先把 query string 转数字，@IsInt 再拒绝小数/非数字。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  page: number = 0;

  /** 页大小默认 20；负值/超上限由服务层 validatePagination 再拦一道（400）。 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  size: number = 20;
}
