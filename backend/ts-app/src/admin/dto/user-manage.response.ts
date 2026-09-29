/**
 * @file user-manage.response.ts
 * @brief 管理端用户列表行 DTO（snake_case 数据库行的 camelCase 投影）。
 * @description 定义列表页单行字段：标识、昵称、邮箱、角色、状态、时间戳与四项社交/内容计数。由 AdminUserQueryService 从 cc_user JOIN 聚合查询映射而来，是管理台表格的数据契约。
 */
/**
 * 后台用户管理的类型化响应值对象，定义管理员可见的用户字段与聚合计数边界。
 * 比公开资料多出 email、role 和 status，但不包含密码、令牌等凭据。
 */
export interface UserManageResponse {
  /** 用户主键，等价于 cc_user.id。 */
  id: number;
  /** 昵称；未设置时为 null，列表展示由前端兜底。 */
  nickname: string | null;
  /** 注册邮箱，支持按它做关键词筛选；可能为空。 */
  email: string | null;
  /** 头像资源 URL。 */
  avatarUrl: string | null;
  /** 性别枚举：UNKNOWN/MALE/FEMALE/OTHER。 */
  gender: string | null;
  /** 角色枚举：USER / ADMIN，比公开资料多出的管理字段之一。 */
  role: string | null;
  /** 账号状态枚举：ACTIVE 正常 / BANNED 已封禁。 */
  status: string | null;
  /** 注册时间，列表默认按它倒序分页。 */
  createdAt: Date | null;
  /** 资料或角色最后一次更新时间。 */
  updatedAt: Date | null;
  /** 最近一次行为事件时间（behavior_event 聚合）；无行为用户为 null。 */
  lastActiveAt: Date | null;
  /** 笔记总数（含全部审核状态）。 */
  noteCount: number;
  /** 粉丝数：follow 表中指向该用户的关注行数。 */
  followerCount: number;
  /** 关注数：该用户主动关注的行数。 */
  followingCount: number;
  /** 收到的赞数：其名下笔记被点赞的累计次数。 */
  likeReceivedCount: number;
}
