/**
 * @file admin-user-mutation.service.ts
 * @brief 管理端用户变更服务：资料编辑、状态切换与会话撤销联动。
 * @description 关键安全不变量：operatorId === targetUserId 时拒绝降权/封禁自己（409），防止锁死唯一管理会话。封禁成功后必须 revokeAll 该用户 refresh token（踢全部会话）；事务边界在本服务，写库成功才触发 Redis/令牌副作用。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { RefreshTokenStore } from "../../security/refresh-token-store";
import type { AdminUserDetailResponse } from "../dto/admin-user-detail.response";
import type { AdminUserUpdateRequest } from "../dto/admin-user-update.request";
import { AdminUserQueryService } from "./admin-user-query.service";

// 三个写入白名单：状态、角色、性别只允许这些字面量落库。
// DTO 层已拦截一次，服务层再规范化校验一次——边界严格、内部可信。
const USER_STATUSES = new Set(["ACTIVE", "BANNED"]);
const USER_ROLES = new Set(["USER", "ADMIN"]);
const USER_GENDERS = new Set(["UNKNOWN", "MALE", "FEMALE", "OTHER"]);

/**
 * 用户资料、角色和账号状态 mutation 的 owner（对应 Java AdminUserMutationService）。
 * 管理员不能移除自己的 ADMIN 角色或封禁自身；封禁后在数据库写入成功后撤销全部 refresh token。
 */
@Injectable()
export class AdminUserMutationService {
  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    private readonly refreshTokenStore: RefreshTokenStore,
    private readonly userQueryService: AdminUserQueryService,
  ) {}

  /**
   * 部分更新用户公开资料或角色，返回更新后的管理员详情。
   * 数据库更新与详情回读的关系：tx 更新 + 提交后回读（移植自 Java 同一事务语义）。
   * 参数：operatorId 当前管理员 ID（用于自我保护校验）；userId 目标用户；request 更新体。
   * 返回：AdminUserDetailResponse（提交后回读的最新详情）。
   * 抛出：badRequest（请求体缺失/字段非法/无可更新字段）、conflict（自降 ADMIN）、
   *       notFound（用户不存在）。
   */
  async updateUser(
    operatorId: number,
    userId: number,
    request: AdminUserUpdateRequest,
  ): Promise<AdminUserDetailResponse> {
    // 入口校验：userId 必须为正、请求体必须存在，尽早失败省去后续拼装。
    validateUpdateRequest(userId, request);
    // 动态拼装 SET 子句实现部分更新：只有显式传入（非 null）的字段才进 UPDATE，
    // 未传字段保持原值——这是"null 字段保持原值"契约的实现方式。
    const assignments: string[] = [];
    const arguments_: unknown[] = [];
    if (request.nickname != null) {
      // 昵称先 trim 再校验：纯空白等价清空被拒，trim 后超长同样拒绝
      // （DTO 只校验原始长度，trim 后可能变短也可能暴露纯空白）。
      const nickname = request.nickname.trim();
      if (nickname.length === 0 || nickname.length > 50) {
        throw BusinessException.badRequest(
          "nickname must contain 1 to 50 characters",
        );
      }
      assignments.push("nickname = ?");
      arguments_.push(nickname);
    }
    if (request.bio != null) {
      // 简介同样 trim 后校验上限；允许为空串（用户有权清空简介）。
      const bio = request.bio.trim();
      if (bio.length > 500) {
        throw BusinessException.badRequest(
          "bio must not exceed 500 characters",
        );
      }
      assignments.push("bio = ?");
      arguments_.push(bio);
    }
    if (request.gender != null) {
      // 性别规范化为大写后过白名单，非法值统一 400。
      assignments.push("gender = ?");
      arguments_.push(
        normalizeRequired(request.gender, "gender", USER_GENDERS),
      );
    }
    if (request.role != null) {
      const role = normalizeRequired(request.role, "role", USER_ROLES);
      // 自我保护：管理员不能把自己的角色降为 USER，
      // 否则可能造成后台没有任何管理员可用（业务上不可恢复的锁死）。
      if (operatorId === userId && role === "USER") {
        throw BusinessException.conflict(
          "An administrator cannot remove their own admin role",
        );
      }
      assignments.push("role = ?");
      arguments_.push(role);
    }
    // 全部字段都未传说明是无意义的空更新，直接 400 而不是白写一次数据库。
    if (assignments.length === 0) {
      throw BusinessException.badRequest(
        "at least one editable field is required",
      );
    }
    // 固定追加 updated_at；userId 最后压入，与 WHERE id = ? 的占位符顺序对应。
    assignments.push("updated_at = NOW()");
    arguments_.push(userId);
    let updated = 0;
    // 事务边界：单条 UPDATE 也走事务执行器，保持与其他 mutation 一致的提交语义。
    await this.executor.transaction(async (tx) => {
      updated = await tx.update(
        "UPDATE cc_user SET " + assignments.join(", ") + " WHERE id = ?",
        arguments_,
      );
    });
    // 影响行数为 0 说明目标用户不存在（而非"没有变化"），按契约返回 404。
    if (updated === 0) {
      throw BusinessException.notFound("User not found");
    }
    // 提交后经查询服务回读详情：保证返回值包含聚合计数且与库内状态一致。
    return this.userQueryService.getUser(userId);
  }

  /**
   * 更新用户 ACTIVE/BANNED 状态；封禁时在数据库写入后撤销全部 refresh token。
   * 参数：operatorId 当前管理员 ID；userId 目标用户；status 目标状态（大小写不敏感）。
   * 抛出：badRequest（id 非法/状态缺失/状态不在白名单）、conflict（自封禁）、
   *       notFound（用户不存在）。
   */
  async updateUserStatus(
    operatorId: number,
    userId: number,
    status: string | null | undefined,
  ): Promise<void> {
    // 目标用户 id 先行校验，非法入参不触碰数据库。
    validateUserId(userId);
    // 状态必填：缺失或纯空白都按 400 处理，避免"静默不改"造成操作假成功。
    if (status == null || status.trim() === "") {
      throw BusinessException.badRequest("Status is required");
    }
    // trim + 大写规范化后过白名单，与 DTO 层校验形成双保险。
    const normalized = status.trim().toUpperCase();
    if (!USER_STATUSES.has(normalized)) {
      throw BusinessException.badRequest("Unsupported user status: " + status);
    }
    // 自我保护：管理员不能封禁自己，防止误操作把自己踢出后台。
    if (operatorId === userId && normalized === "BANNED") {
      throw BusinessException.conflict(
        "An administrator cannot ban their own account",
      );
    }
    let updated = 0;
    // 事务边界：状态写入单独成事务；token 撤销刻意放在事务之外（见下）。
    await this.executor.transaction(async (tx) => {
      updated = await tx.update(
        "UPDATE cc_user SET status = ?, updated_at = NOW() WHERE id = ?",
        [normalized, userId],
      );
    });
    if (updated === 0) {
      throw BusinessException.notFound("User not found");
    }
    // 封禁的联动动作：撤销该用户全部 refresh token，使其无法换取新 access token
    // （存量 access token 短 TTL 自然过期）。放在 DB 提交之后执行：
    // 只有确认封禁落库才销毁会话，且 Redis 撤销失败不影响已生效的封禁状态。
    if (normalized === "BANNED") {
      await this.refreshTokenStore.revokeAll(userId);
    }
    // 运营审计日志：记录谁的状态被改成了什么，便于追溯封禁/解封历史。
    console.info(`User ${userId} status updated to ${normalized}`);
  }
}

// 更新请求入口校验：userId 为正且请求体存在；请求体缺失无法谈"部分更新"。
function validateUpdateRequest(
  userId: number,
  request: AdminUserUpdateRequest | null | undefined,
): void {
  validateUserId(userId);
  if (request == null) {
    throw BusinessException.badRequest("request body is required");
  }
}

// 用户 id 基础校验：非正数不可能是合法主键，提前 400 避免无效查询。
function validateUserId(userId: number): void {
  if (userId == null || userId <= 0) {
    throw BusinessException.badRequest("user id must be positive");
  }
}

// 必填枚举规范化：trim + 大写后必须命中白名单，否则 400 并回显原始值与字段名。
function normalizeRequired(
  value: string,
  field: string,
  allowed: Set<string>,
): string {
  const normalized = value == null ? "" : value.trim().toUpperCase();
  if (!allowed.has(normalized)) {
    throw BusinessException.badRequest(
      "Unsupported user " + field + ": " + value,
    );
  }
  return normalized;
}
