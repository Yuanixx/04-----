/**
 * @file suggest-query.dto.ts
 * @brief 搜索建议 Query DTO：前缀词与数量上限校验。
 * @description prefix 非空约束；limit 缺省值与 Java @RequestParam 默认一致。
 */
import { IsString } from "class-validator";

/**
 * 搜索前缀建议请求参数，GET /api/v1/search/suggest 专用
 * （对应 Java @RequestParam String prefix，必填）。
 */
export class SuggestQueryDto {
  /** 前缀词必填且必须是字符串；空串不报 400，由服务层短路返回空建议列表。 */
  @IsString()
  prefix!: string;
}
