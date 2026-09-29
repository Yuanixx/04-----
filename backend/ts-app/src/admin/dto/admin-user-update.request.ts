/**
 * @file admin-user-update.request.ts
 * @brief 管理端编辑用户资料的请求 DTO（昵称/性别/简介/角色等可选字段）。
 * @description 全部字段可省略，服务层只更新出现的字段（部分更新语义）。校验规则镜像 Java Bean Validation 注解；role 变更受"不得操作自己"的业务约束保护（见 AdminUserMutationService）。
 */
import { IsOptional, Matches, MaxLength } from "class-validator";

/**
 * 管理员对用户公开资料和角色的部分更新。null 字段保持原值，显式空白昵称会被服务层拒绝；
 * 联系方式、密码、状态和凭据不在此契约内，管理员也不能借此移除自己的 ADMIN 角色。
 */
export class AdminUserUpdateRequest {
  /**
   * 新昵称；undefined 表示不修改该字段（部分更新语义）。
   * 服务层会 trim 后校验 1..50 字符，纯空白等价于清空而被拒绝。
   */
  @IsOptional()
  @MaxLength(50, { message: "nickname must not exceed 50 characters" })
  nickname?: string;

  /** 新个人简介；undefined 保持原值，trim 后超 500 字符会被服务层拒绝。 */
  @IsOptional()
  @MaxLength(500, { message: "bio must not exceed 500 characters" })
  bio?: string;

  /**
   * 性别枚举：UNKNOWN 未填写 / MALE / FEMALE / OTHER。
   * 大小写不敏感，服务层统一规范化为大写后落库。
   */
  @IsOptional()
  @Matches(/^(UNKNOWN|MALE|FEMALE|OTHER)$/i, { message: "unsupported gender" })
  gender?: string;

  /**
   * 角色枚举：USER 普通用户 / ADMIN 管理员。
   * 管理员不能把自己从 ADMIN 降级为 USER（服务层抛 conflict），
   * 避免后台失去最后一个可操作的管理员。
   */
  @IsOptional()
  @Matches(/^(USER|ADMIN)$/i, { message: "unsupported role" })
  role?: string;
}
