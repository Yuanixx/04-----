/**
 * @file admin-user-detail.response.ts
 * @brief 管理端用户详情响应 DTO（含统计与状态字段）。
 * @description 承载 /admin/users/:id 详情接口的出参契约：基础资料、角色、状态、活跃时间与内容/社交计数。字段命名与 Java 管理端 JSON 完全一致，禁止增删字段以免破坏前端管理台兼容性。
 */
/**
 * 管理员可见的用户详情，不暴露密码、令牌或向量原值。
 * 活动时间和四项计数来自关联表聚合，与用户基本资料不是锁定的一致性快照。
 */
export interface AdminUserDetailResponse {
  /** 用户主键，等价于 cc_user.id；管理端所有用户级接口都以它定位目标用户。 */
  id: number;
  /** 昵称；历史数据可能未设置故允许 null，前端展示时需自行兜底。 */
  nickname: string | null;
  /** 注册邮箱，登录标识之一；第三方或早期账号可能为空。 */
  email: string | null;
  /** 手机号；比列表接口多出的敏感字段，仅在详情页按需展示。 */
  phone: string | null;
  /** 头像资源 URL，指向媒体存储地址。 */
  avatarUrl: string | null;
  /** 个人简介文本，最长 500 字符。 */
  bio: string | null;
  /** 性别枚举：UNKNOWN/MALE/FEMALE/OTHER（写入时大小写不敏感）。 */
  gender: string | null;
  /** 角色枚举：USER 普通用户 / ADMIN 管理员，决定能否进入后台。 */
  role: string | null;
  /** 账号状态枚举：ACTIVE 正常 / BANNED 已封禁（封禁会撤销全部 refresh token）。 */
  status: string | null;
  /** 注册时间（数据库 timestamptz 映射为 Date）。 */
  createdAt: Date | null;
  /** 资料或角色最后一次被更新的时间。 */
  updatedAt: Date | null;
  /** 最近一次行为事件时间，来自 behavior_event 聚合；从无行为的用户为 null。 */
  lastActiveAt: Date | null;
  /** 该用户笔记总数，含 PENDING/APPROVED/REJECTED/DELETED 全部状态。 */
  noteCount: number;
  /** 粉丝数：follow 表中 followee 指向该用户的行数。 */
  followerCount: number;
  /** 关注数：follow 表中 follower 指向该用户的行数。 */
  followingCount: number;
  /** 收到的赞数：其名下笔记被 user_like 点赞的累计次数。 */
  likeReceivedCount: number;
}
