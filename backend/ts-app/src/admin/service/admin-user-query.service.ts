/**
 * @file admin-user-query.service.ts
 * @brief 管理端用户查询服务：筛选分页列表与详情（LIKE 通配符转义）。
 * @description 构建带 status/role/keyword 过滤的 COUNT+列表双查询；keyword 经 LIKE 通配符转义后按字面量匹配，防止 %/_ 扩大为任意匹配。行数据 snake_case → camelCase 映射为稳定 record，供列表/详情 DTO 复用。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import type { AdminUserDetailResponse } from "../dto/admin-user-detail.response";
import type { AdminUserPageResponse } from "../dto/admin-user-page.response";
import type { UserManageResponse } from "../dto/user-manage.response";

// 列表筛选白名单：status/role 只接受这些字面量；"all" 哨兵在
// normalizeOptional 中被解释为"不过滤"。
const USER_STATUSES = new Set(["ACTIVE", "BANNED"]);
const USER_ROLES = new Set(["USER", "ADMIN"]);

/** 最近活跃时间子查询，列表与详情共用同一 SQL 片段，避免两处维护漂移。 */
// 派生表先按 user_id 聚合出每人的 MAX(timestamp)，再 LEFT JOIN 回主表：
// 用 LEFT 保证从无行为的用户不被过滤掉（其 last_active_at 为 NULL）。
const LAST_ACTIVE_JOIN =
  "LEFT JOIN (SELECT user_id, MAX(timestamp) AS last_active_at FROM behavior_event GROUP BY user_id) la ON la.user_id = u.id";

/**
 * 用户列表、详情和 JDBC 行映射的只读 owner（对应 Java AdminUserQueryService）。
 */
@Injectable()
export class AdminUserQueryService {
  constructor(@Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor) {}

  /**
   * 分页读取用户，并按昵称/邮箱/ID、状态和角色筛选。聚合计数使用子查询，避免列表 N+1。
   * 参数：page 页码（0 起）；size 页大小（1..100）；status/role 可选精确过滤；
   *       keyword 可选模糊匹配（昵称/邮箱子串或精确用户 ID）。
   * 返回：AdminUserPageResponse（items + total + page + size）。
   * 抛出：badRequest（分页越界、status/role 非法、keyword 超 100 字符）。
   */
  async getUsers(
    page: number,
    size: number,
    status: string | null | undefined,
    role: string | null | undefined,
    keyword: string | null | undefined,
  ): Promise<AdminUserPageResponse> {
    // 先校验分页边界：size 上限 100 限制单次扫描量，page 负数无意义。
    validateOffsetPage(page, size);
    // 统一拼装 WHERE 与参数：COUNT 与明细共用，保证 total 口径一致。
    const filters = buildFilters(status, role, keyword);
    // 计数 SQL：只扫 cc_user 主表 + 同一 WHERE，不 JOIN 聚合派生表，
    // 因为过滤条件全部落在 u.* 上，JOIN 不影响 total 却成倍放大计数成本。
    const countSql = "SELECT COUNT(*) FROM cc_user u" + filters.where;
    // 明细 SQL 的四个 LEFT JOIN 派生表各自先 GROUP BY 聚合再关联：
    // 这是"一次查询带出四项计数"的防 N+1 写法——若逐用户回查计数会放大 N 倍。
    // COALESCE(...,0) 把无任何笔记/关注/点赞的用户补成 0 而非 NULL。
    // like_received 的口径：赞记在笔记上，经 user_like→note 归属到笔记作者。
    const querySql =
      `SELECT u.id, u.nickname, u.email, u.avatar_url, u.gender, u.role, u.status,
       u.created_at, u.updated_at, la.last_active_at,
       COALESCE(ns.note_count, 0) AS note_count,
       COALESCE(fs.follower_count, 0) AS follower_count,
       COALESCE(fgs.following_count, 0) AS following_count,
       COALESCE(ls.like_received_count, 0) AS like_received_count
FROM cc_user u
LEFT JOIN (SELECT user_id, COUNT(*) AS note_count FROM note GROUP BY user_id) ns ON ns.user_id = u.id
LEFT JOIN (SELECT followee_id, COUNT(*) AS follower_count FROM follow GROUP BY followee_id) fs ON fs.followee_id = u.id
LEFT JOIN (SELECT follower_id, COUNT(*) AS following_count FROM follow GROUP BY follower_id) fgs ON fgs.follower_id = u.id
LEFT JOIN (
    SELECT n.user_id, COUNT(*) AS like_received_count
    FROM user_like ul JOIN note n ON n.id = ul.note_id
    GROUP BY n.user_id
) ls ON ls.user_id = u.id
` +
      LAST_ACTIVE_JOIN +
      "\n" +
      filters.where +
      // 排序双键：created_at DESC 为主，id DESC 决胜同秒注册的用户，
      // 保证 offset 翻页时行序确定、不因并列键来回跳动。
      " ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?";
    // 先 COUNT 后取页；参数顺序：过滤条件在前，LIMIT/OFFSET 在后与占位符对应。
    const total = await this.executor.queryForObject<number>(
      countSql,
      filters.arguments,
    );
    const users = await this.executor.queryForList<Record<string, unknown>>(
      querySql,
      [...filters.arguments, size, page * size],
    );
    // 行映射为强类型响应；total 兜底 0 防御驱动异常返回。
    return {
      items: users.map(toUserManageResponse),
      total: total ?? 0,
      page,
      size,
    };
  }

  /**
   * 返回管理员可见的用户详情和聚合计数，不暴露密码、令牌或向量字段。
   * 参数：userId 目标用户主键。返回：AdminUserDetailResponse。
   * 抛出：badRequest（id 非正）、notFound（用户不存在）。
   */
  async getUser(userId: number): Promise<AdminUserDetailResponse> {
    // id 先行校验，非法主键不发起查询。
    validateUserId(userId);
    // 与列表同一套聚合派生表 + LAST_ACTIVE_JOIN，仅把过滤换成主键等值：
    // 详情与列表的计数口径因此天然一致，不会出现两处数字对不上的问题。
    const rows = await this.executor.queryForList<Record<string, unknown>>(
      `SELECT u.id, u.nickname, u.email, u.phone, u.avatar_url, u.bio, u.gender,
       u.role, u.status, u.created_at, u.updated_at, la.last_active_at,
       COALESCE(ns.note_count, 0) AS note_count,
       COALESCE(fs.follower_count, 0) AS follower_count,
       COALESCE(fgs.following_count, 0) AS following_count,
       COALESCE(ls.like_received_count, 0) AS like_received_count
FROM cc_user u
LEFT JOIN (SELECT user_id, COUNT(*) AS note_count FROM note GROUP BY user_id) ns ON ns.user_id = u.id
LEFT JOIN (SELECT followee_id, COUNT(*) AS follower_count FROM follow GROUP BY followee_id) fs ON fs.followee_id = u.id
LEFT JOIN (SELECT follower_id, COUNT(*) AS following_count FROM follow GROUP BY follower_id) fgs ON fgs.follower_id = u.id
LEFT JOIN (
    SELECT n.user_id, COUNT(*) AS like_received_count
    FROM user_like ul JOIN note n ON n.id = ul.note_id
    GROUP BY n.user_id
) ls ON ls.user_id = u.id
` +
      LAST_ACTIVE_JOIN +
      "\nWHERE u.id = ?",
      [userId],
    );
    // 空结果即用户不存在，按业务契约抛 404 而非返回空对象。
    if (rows.length === 0) {
      throw BusinessException.notFound("User not found");
    }
    const row = rows[0];
    // 上方 length===0 已抛错，守卫仅为满足 noUncheckedIndexedAccess。
    if (row == null) {
      throw BusinessException.notFound("User not found");
    }
    return toAdminUserDetail(row);
  }
}

// 过滤条件的中间结构：where 是可拼接的 SQL 片段（可能为空串），
// arguments 与其中占位符一一对应，供 COUNT 与明细两条 SQL 复用。
interface UserFilters {
  where: string;
  arguments: unknown[];
}

// 拼装列表过滤条件：status/role 精确匹配 + keyword 模糊/ID 匹配，AND 连接。
// 全部值走参数占位符，仅 WHERE 结构是白名单拼出来的，杜绝注入面。
function buildFilters(
  status: string | null | undefined,
  role: string | null | undefined,
  keyword: string | null | undefined,
): UserFilters {
  // "all"/空串/null 统一解释为不过滤（前端全量 tab 的约定），其余值过白名单。
  const normalizedStatus = normalizeOptional(status, "status", USER_STATUSES);
  const normalizedRole = normalizeOptional(role, "role", USER_ROLES);
  // 关键词 trim 后限制 100 字符：LIKE 前后加 % 会放大扫描量，必须给输入设上界。
  const normalizedKeyword = keyword == null ? null : keyword.trim();
  if (normalizedKeyword != null && normalizedKeyword.length > 100) {
    throw BusinessException.badRequest(
      "keyword must not exceed 100 characters",
    );
  }
  const conditions: string[] = [];
  const arguments_: unknown[] = [];
  // status/role 仅在调用方显式传入时才追加条件（可选精确过滤）。
  addExactFilter(conditions, arguments_, "u.status = ?", normalizedStatus);
  addExactFilter(conditions, arguments_, "u.role = ?", normalizedRole);
  if (normalizedKeyword != null && normalizedKeyword !== "") {
    // 关键词三路匹配：昵称子串 OR 邮箱子串 OR 用户 ID 精确相等。
    // LOWER 实现大小写不敏感；COALESCE(email,'') 防 NULL 参与 OR 后整体失真；
    // ESCAPE '\\' 声明反斜杠为转义符，配合 escapeLikePattern 使用。
    conditions.push(
      "(LOWER(u.nickname) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.email, '')) LIKE ? ESCAPE '\\' OR CAST(u.id AS TEXT) = ?)",
    );
    // 模式两侧加 % 做子串匹配；通配符已转义，用户输入的 % _ \ 按字面量处理。
    const pattern =
      "%" + escapeLikePattern(normalizedKeyword.toLowerCase()) + "%";
    arguments_.push(pattern, pattern, normalizedKeyword);
  }
  // 无任何条件时返回空 where，避免生成孤立的 WHERE 关键字。
  return {
    where: conditions.length === 0 ? "" : " WHERE " + conditions.join(" AND "),
    arguments: arguments_,
  };
}

// 可选精确过滤的小工具：value 存在才追加条件与参数，保持"未传即不过滤"语义。
function addExactFilter(
  conditions: string[],
  arguments_: unknown[],
  expression: string,
  value: string | null | undefined,
): void {
  if (value != null) {
    conditions.push(expression);
    arguments_.push(value);
  }
}

// 偏移分页边界：page 从 0 起；size 限 1..100，兼顾可用性与查询成本。
function validateOffsetPage(page: number, size: number): void {
  if (page < 0) {
    throw BusinessException.badRequest("page must not be negative");
  }
  if (size < 1 || size > 100) {
    throw BusinessException.badRequest("size must be between 1 and 100");
  }
}

// 用户 id 基础校验：非正数不可能是合法主键，提前 400。
function validateUserId(userId: number): void {
  if (userId == null || userId <= 0) {
    throw BusinessException.badRequest("user id must be positive");
  }
}

// 可选枚举规范化：null/空白/"all"（任意大小写）都视为不过滤返回 null；
// 其余值 trim + 大写后必须命中白名单，非法值 400 并回显原始输入。
function normalizeOptional(
  value: string | null | undefined,
  field: string,
  allowed: Set<string>,
): string | null {
  if (
    value == null ||
    value.trim() === "" ||
    value.trim().toLowerCase() === "all"
  ) {
    return null;
  }
  const normalized = value.trim().toUpperCase();
  if (!allowed.has(normalized)) {
    throw BusinessException.badRequest(
      "Unsupported user " + field + ": " + value,
    );
  }
  return normalized;
}

// LIKE 通配符转义：先转义反斜杠本身，再转 % 和 _，
// 保证用户输入按字面量匹配，同时防止构造恶意通配模式拖慢查询。
function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// 列表行映射：snake_case 数据行 → camelCase 强类型响应；
// 数值/文本/时间分别经 number/text/toInstant 兜底，脏数据不致 500。
function toUserManageResponse(
  row: Record<string, unknown>,
): UserManageResponse {
  return {
    id: number(row.id),
    nickname: text(row.nickname),
    email: text(row.email),
    avatarUrl: text(row.avatar_url),
    gender: text(row.gender),
    role: text(row.role),
    status: text(row.status),
    createdAt: toInstant(row.created_at),
    updatedAt: toInstant(row.updated_at),
    lastActiveAt: toInstant(row.last_active_at),
    noteCount: number(row.note_count),
    followerCount: number(row.follower_count),
    followingCount: number(row.following_count),
    likeReceivedCount: number(row.like_received_count),
  };
}

// 详情行映射：比列表多映射 phone 与 bio 两个敏感/长文字段，其余口径一致。
function toAdminUserDetail(
  row: Record<string, unknown>,
): AdminUserDetailResponse {
  return {
    id: number(row.id),
    nickname: text(row.nickname),
    email: text(row.email),
    phone: text(row.phone),
    avatarUrl: text(row.avatar_url),
    bio: text(row.bio),
    gender: text(row.gender),
    role: text(row.role),
    status: text(row.status),
    createdAt: toInstant(row.created_at),
    updatedAt: toInstant(row.updated_at),
    lastActiveAt: toInstant(row.last_active_at),
    noteCount: number(row.note_count),
    followerCount: number(row.follower_count),
    followingCount: number(row.following_count),
    likeReceivedCount: number(row.like_received_count),
  };
}

// 数值兜底转换：null 归 0；number 直接用；字符串安全解析，非法值归 0。
function number(value: unknown): number {
  if (value == null) {
    return 0;
  }
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

// 文本兜底转换：null 透传为 null（字段可空语义），其余统一 String 化。
function text(value: unknown): string | null {
  return value == null ? null : String(value);
}

// 时间戳兜底转换：Date 原样返回；字符串尝试解析，非法时间返回 null 不抛错。
function toInstant(value: unknown): Date | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Date) {
    return value;
  }
  try {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}
