/**
 * @file update-profile-query.dto.ts
 * @brief 资料更新请求 DTO：昵称/头像/简介/性别等可选字段。
 * @description 部分更新语义：未出现字段不动；长度约束与 Java 一致，非法值 400 VALIDATION_FAILED。
 */
import { IsOptional, IsString } from "class-validator";

/**
 * 更新当前用户资料的查询参数（对应 Java UserController PUT /users/me 的三个可空 @RequestParam）。
 */
export class UpdateProfileQuery {
  /** 昵称；缺省表示不修改，非空时整串覆盖旧值。 */
  @IsOptional()
  @IsString()
  nickname?: string;

  /** 个人简介；缺省表示不修改。 */
  @IsOptional()
  @IsString()
  bio?: string;

  /** 性别标记（注册默认 UNKNOWN）；缺省表示不修改。 */
  @IsOptional()
  @IsString()
  gender?: string;
}
