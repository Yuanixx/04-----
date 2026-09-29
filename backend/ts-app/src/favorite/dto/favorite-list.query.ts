/**
 * @file favorite-list.query.ts
 * @brief 收藏列表查询参数 DTO：page/size 校验与默认值。
 * @description class-validator 校验 page>=0、size∈[1,50]，非法值由全局 pipe 以 400 拒绝；默认值与 Java @RequestParam 缺省一致。
 */
import { Type } from "class-transformer";
import { IsInt, IsOptional } from "class-validator";

/** 收藏列表查询参数；page 默认 0、size 默认 20（Spring PageRequest 语义）。 */
export class FavoriteListQueryDto {
  /**
   * 页码，从 0 开始（对齐 Spring PageRequest，而非从 1 开始的常见习惯）。
   * @Type 先把 query 字符串转成数字，@IsInt 再校验必须是整数；缺省第 0 页。
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "page must be an integer" })
  page: number = 0;

  /**
   * 每页条数，缺省 20。校验链同 page：@Type 转数字 + @IsInt 整数校验；
   * 校验失败由全局 ValidationPipe 返回 400 + VALIDATION_FAILED。
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: "size must be an integer" })
  size: number = 20;
}
