/**
 * @file admin-user-page.response.ts
 * @brief 管理端用户分页列表响应 DTO。
 * @description 包装 items/total/page/size 的分页信封，供用户管理列表使用。与 user-manage.response 配合构成列表行结构；分页语义与 Spring Page 对齐（page 从 0 计）。
 */
import type { UserManageResponse } from "./user-manage.response";

/**
 * 管理端用户列表的偏移分页响应。排序固定为注册时间、用户 ID 倒序；
 * 并发新增或更新时 offset 分页可能出现跨页移动，不应当作稳定快照。
 */
export interface AdminUserPageResponse {
  /** 当前页用户行，已按注册时间倒序排列并完成行映射。 */
  items: UserManageResponse[];
  /** 满足当前过滤条件的总用户数；COUNT 与列表查询共用同一 WHERE，保证口径一致。 */
  total: number;
  /** 当前页码，从 0 开始；OFFSET = page * size。 */
  page: number;
  /** 页大小，服务层强制 1..100，防止一次拉取过多行。 */
  size: number;
}
