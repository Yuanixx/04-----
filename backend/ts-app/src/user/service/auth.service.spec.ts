import { beforeEach, describe, expect, it, vi } from "vitest";
import { BusinessException } from "../../common/exceptions/business-exception";
import { type Db } from "../../db/kysely";
import {
  type JwtClaims,
  type JwtTokenProvider,
} from "../../security/jwt-token-provider";
import { type RefreshTokenStore } from "../../security/refresh-token-store";
import type { User } from "../domain/user";
import { type LoginRequest } from "../dto/login-request";
import { UserRepository } from "../repository/user.repository";
import { AuthService } from "./auth.service";
import { type AuthSessionService } from "./auth-session.service";

/**
 * bcryptjs 为纯计算依赖，整体替换以消除真实哈希开销并使校验结果可编排；
 * vi.hoisted 确保 mock 函数先于 vi.mock 工厂提升执行而创建，
 * 各用例可直接操控 hashMock/compareMock 的返回值。
 */
const { hashMock, compareMock } = vi.hoisted(() => ({
  hashMock: vi.fn(),
  compareMock: vi.fn(),
}));

vi.mock("bcryptjs", () => ({
  default: { hash: hashMock, compare: compareMock },
}));

/**
 * 【文件头五要素】
 * ① 被测对象：AuthService——负责口令校验、双令牌（access/refresh）签发与
 *    单次轮换、按设备/全量会话撤销、公开资料统计聚合。
 * ② 测试体系位置：user 模块服务层单测，移植自 AuthServiceTest.java 全部 8 个用例，
 *    是认证安全语义移植 parity 的核心证据。
 * ③ mock 边界：bcryptjs 经 vi.mock 整体替换；用户仓库/JWT 提供器/Redis 令牌存储/
 *    会话服务均为 vi.fn() 替身；首例另以 Kysely 链式桩直测 UserRepository 的锁语义。
 * ④ 关键设计决策：TS 无 @Transactional/@Lock 注解可反射，改用 invocationCallOrder
 *    断言调用顺序 + FOR UPDATE 链式桩，等价验证"先验密、后进串行区"的锁纪律。
 * ⑤ 运行方式：npx vitest run src/user/service/auth.service.spec.ts。
 */
describe("AuthService", () => {
  let userRepository: Record<string, ReturnType<typeof vi.fn>>;
  let tokenProvider: Record<string, ReturnType<typeof vi.fn>>;
  let refreshTokenStore: Record<string, ReturnType<typeof vi.fn>>;
  let authSessionService: Record<string, ReturnType<typeof vi.fn>>;
  let authService: AuthService;
  let activeUser: User;

  /**
   * 每例重建全部替身与基线夹具：
   * - userRepository/tokenProvider/refreshTokenStore：方法名与生产接口一一对应的空 vi.fn()；
   * - authSessionService：登录签发委托点，隔离短事务串行区以便单独断言；
   * - activeUser：ACTIVE 状态基线用户（id=7），封禁用例就地改写其 status。
   */
  beforeEach(() => {
    userRepository = {
      findByEmail: vi.fn(),
      findByPhone: vi.fn(),
      findById: vi.fn(),
      findByIdForUpdate: vi.fn(),
      existsByEmail: vi.fn(),
      existsByPhone: vi.fn(),
      insert: vi.fn(),
      update: vi.fn(),
      findProfileStats: vi.fn(),
    };
    tokenProvider = {
      generateAccessToken: vi.fn(),
      generateRefreshToken: vi.fn(),
      validateAccessToken: vi.fn(),
      validateRefreshToken: vi.fn(),
      getRefreshDeviceId: vi.fn(),
      getAccessExpirationSeconds: vi.fn(),
      getRefreshExpirationMs: vi.fn(),
    };
    refreshTokenStore = {
      canonicalDeviceId: vi.fn(),
      save: vi.fn(),
      rotate: vi.fn(),
      revoke: vi.fn(),
      revokeAll: vi.fn(),
    };
    authSessionService = { issueLogin: vi.fn() };
    authService = new AuthService(
      userRepository as unknown as UserRepository,
      tokenProvider as unknown as JwtTokenProvider,
      refreshTokenStore as unknown as RefreshTokenStore,
      authSessionService as unknown as AuthSessionService,
    );
    activeUser = {
      id: 7,
      nickname: "reader",
      email: "reader@example.com",
      phone: null,
      password: "hash",
      avatarUrl: null,
      bio: null,
      gender: "UNKNOWN",
      role: "USER",
      status: "ACTIVE",
      createdAt: new Date("2024-01-01T00:00:00.000Z"),
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    };
  });

  // 测试点：会话签发与刷新路径应在事务内以 FOR UPDATE 悲观写锁读取用户行。
  // 预置：Kysely 链式桩（每方法返回自身）+ 真实 UserRepository 包裹桩 db；
  // 步骤：调用 findByIdForUpdate(7)；
  // 预期：返回行数据、transaction 被开启、forUpdate 被调用——
  // TS 无 @Lock 注解可反射，以此等价验证 PESSIMISTIC_WRITE 锁纪律。
  it("declares pessimistic write lock inside a transaction for session issuance and refresh", async () => {
    // Kysely 查询构建器链式桩：每个方法返回自身以支持任意调用顺序；
    // executeTakeFirst 返回 snake_case 行数据，模拟真实数据库结果。
    const chain = {
      selectFrom: vi.fn(() => chain),
      selectAll: vi.fn(() => chain),
      where: vi.fn(() => chain),
      forUpdate: vi.fn(() => chain),
      executeTakeFirst: vi.fn(async () => ({
        id: 7,
        nickname: "reader",
        email: "reader@example.com",
        phone: null,
        password: "hash",
        avatar_url: null,
        bio: null,
        gender: "UNKNOWN",
        role: "USER",
        status: "ACTIVE",
        created_at: new Date("2024-01-01T00:00:00.000Z"),
        updated_at: new Date("2024-01-01T00:00:00.000Z"),
      })),
    };
    // transaction.execute 直通回调，让链式桩在事务作用域内生效。
    const db = {
      transaction: vi.fn(() => ({
        execute: vi.fn(async (cb: (trx: unknown) => unknown) => cb(chain)),
      })),
    };
    // 用真实 Repository 类包裹桩 db：验证 SQL 构建层确实发出 FOR UPDATE，
    // 而非仅验证某个 mock 方法被调用。
    const repository = new UserRepository(db as unknown as Db);

    const locked = await repository.findByIdForUpdate(7);

    expect(locked?.id).toBe(7);
    // 三项断言共同锁定：查询确实运行在事务内、且确为悲观写锁。
    expect(db.transaction).toHaveBeenCalled();
    expect(chain.forUpdate).toHaveBeenCalled();
  });

  // 测试点：login 应先完成普通查询与密码校验，再委托短事务串行签发会话。
  // 预置：有效用户 + compareMock=true + issueLogin 返回双令牌；
  // 步骤：login(request) 后检查调用顺序；
  // 预期：invocationCallOrder 满足 查询→验密→签发，且全程未触碰
  // findByIdForUpdate（密码校验不持锁，避免放大锁竞争面）。
  it("login checks password before entering serialized session section", async () => {
    const request: LoginRequest = {
      email: "reader@example.com",
      password: "password",
      deviceId: "browser-a",
    };
    userRepository.findByEmail.mockResolvedValue(activeUser);
    compareMock.mockResolvedValue(true);
    authSessionService.issueLogin.mockResolvedValue({
      user: activeUser,
      accessToken: "access",
      refreshToken: "refresh",
    });

    await authService.login(request);

    expect(userRepository.findByEmail).toHaveBeenCalledWith(
      "reader@example.com",
    );
    expect(compareMock).toHaveBeenCalledWith("password", "hash");
    expect(authSessionService.issueLogin).toHaveBeenCalledWith(7, "browser-a");
    // invocationCallOrder 断言是锁纪律的等价物：查询→验密→串行签发；
    // 顺序颠倒即口令校验被拖入持锁区间，会放大锁竞争面。
    expect(userRepository.findByEmail.mock.invocationCallOrder[0]).toBeLessThan(
      compareMock.mock.invocationCallOrder[0],
    );
    expect(compareMock.mock.invocationCallOrder[0]).toBeLessThan(
      authSessionService.issueLogin.mock.invocationCallOrder[0],
    );
    // login 全程不得触碰行锁——"密码校验不持锁"契约的直接证据。
    expect(userRepository.findByIdForUpdate).not.toHaveBeenCalled();
  });

  // 测试点：错误密码不得进入任何持锁或 Redis 写入路径。
  // 预置：compareMock=false；步骤：login 并捕获异常；
  // 预期：401 BusinessException、文案与"邮箱不存在"共用 "Invalid email or password"
  // （阻断账号枚举）、issueLogin 未被调用。
  it("wrong password never enters serialized session section", async () => {
    const request: LoginRequest = {
      email: "reader@example.com",
      password: "wrong",
      deviceId: "browser-a",
    };
    userRepository.findByEmail.mockResolvedValue(activeUser);
    compareMock.mockResolvedValue(false);

    const error = await authService.login(request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BusinessException);
    expect((error as BusinessException).status).toBe(401);
    // 邮箱不存在与密码错误共用同一文案，阻断按响应差异枚举有效账号。
    expect((error as BusinessException).message).toBe(
      "Invalid email or password",
    );
    expect(authSessionService.issueLogin).not.toHaveBeenCalled();
  });

  // 测试点：有效 Claims 与 Redis CAS 成功时应返回新双令牌并精确替换旧令牌。
  // 预置：完整令牌提供器编排 + rotate 返回 true；
  // 步骤：refreshToken("old-refresh")；
  // 预期：响应携带 new-access/new-refresh/expiresIn=900，且 rotate 收到
  // (7, "browser-a", "old-refresh", "new-refresh", 123000) 五参数——
  // 任何错位都会破坏"旧令牌作废、新令牌生效"的轮换语义。
  it("rotates whitelisted refresh token exactly once", async () => {
    tokenProvider.validateRefreshToken.mockResolvedValue({
      sub: "7",
      token_type: "refresh",
      device_id: "browser-a",
    } as JwtClaims);
    userRepository.findByIdForUpdate.mockResolvedValue(activeUser);
    tokenProvider.getRefreshDeviceId.mockReturnValue("browser-a");
    refreshTokenStore.canonicalDeviceId.mockReturnValue("browser-a");
    tokenProvider.generateAccessToken.mockResolvedValue("new-access");
    tokenProvider.generateRefreshToken.mockResolvedValue("new-refresh");
    tokenProvider.getRefreshExpirationMs.mockReturnValue(123_000);
    tokenProvider.getAccessExpirationSeconds.mockReturnValue(900);
    refreshTokenStore.rotate.mockResolvedValue(true);

    const response = await authService.refreshToken("old-refresh");

    expect(response.accessToken).toBe("new-access");
    expect(response.refreshToken).toBe("new-refresh");
    expect(response.expiresIn).toBe(900);
    // 五参数精确匹配：旧令牌须原样进入 CAS 比对，新令牌与 TTL 一并落库，
    // 任何参数错位都会导致轮换语义（旧令牌作废、新令牌生效）被破坏。
    expect(refreshTokenStore.rotate).toHaveBeenCalledWith(
      7,
      "browser-a",
      "old-refresh",
      "new-refresh",
      123_000,
    );
  });

  // 测试点：Redis CAS 失败（已撤销/已消费令牌）时应返回 401。
  // 预置：rotate 返回 false；步骤：refreshToken("replayed") 并捕获异常；
  // 预期：401 BusinessException——防止已撤销或已消费令牌被重放。
  it("rejects revoked or replayed refresh token", async () => {
    tokenProvider.validateRefreshToken.mockResolvedValue({
      sub: "7",
      token_type: "refresh",
      device_id: "browser-a",
    } as JwtClaims);
    userRepository.findByIdForUpdate.mockResolvedValue(activeUser);
    tokenProvider.getRefreshDeviceId.mockReturnValue("browser-a");
    refreshTokenStore.canonicalDeviceId.mockReturnValue("browser-a");
    tokenProvider.generateAccessToken.mockResolvedValue("unused-access");
    tokenProvider.generateRefreshToken.mockResolvedValue("unused-refresh");
    tokenProvider.getRefreshExpirationMs.mockReturnValue(123_000);
    refreshTokenStore.rotate.mockResolvedValue(false);

    const error = await authService
      .refreshToken("replayed")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BusinessException);
    expect((error as BusinessException).status).toBe(401);
  });

  // 测试点：BANNED 用户刷新应撤销全部会话且不轮换令牌。
  // 预置：activeUser.status 改为 BANNED + 有效 refresh Claims；
  // 步骤：refreshToken 并捕获异常；
  // 预期：403、revokeAll(7) 被调用、rotate 未被调用（封禁后不得续期）。
  it("banned account cannot refresh and all sessions are revoked", async () => {
    activeUser.status = "BANNED";
    tokenProvider.validateRefreshToken.mockResolvedValue({
      sub: "7",
      token_type: "refresh",
    } as JwtClaims);
    userRepository.findByIdForUpdate.mockResolvedValue(activeUser);

    const error = await authService
      .refreshToken("old-refresh")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BusinessException);
    expect((error as BusinessException).status).toBe(403);
    expect(refreshTokenStore.revokeAll).toHaveBeenCalledWith(7);
    expect(refreshTokenStore.rotate).not.toHaveBeenCalled();
  });

  // 测试点：logout 在有设备值与空值时应分别映射到单设备与全设备撤销。
  // 预置：无特殊编排；步骤：分别以 "browser-a" 与 null 登出；
  // 预期：revoke(7,"browser-a") 与 revokeAll(7) 各被调用一次，
  // 保护登出范围语义不被混用。
  it("logout revokes one device or all devices", async () => {
    await authService.logout(7, "browser-a");
    await authService.logout(7, null);

    expect(refreshTokenStore.revoke).toHaveBeenCalledWith(7, "browser-a");
    expect(refreshTokenStore.revokeAll).toHaveBeenCalledWith(7);
  });

  // 测试点：公开资料应使用真实聚合统计并准确映射四项计数。
  // 预置：findById 返回用户 + findProfileStats 返回四项统计；
  // 步骤：getProfile(7)；
  // 预期：noteCount/followerCount/followingCount/likeReceivedCount 逐一对应，
  // 且 findProfileStats 以 7 调用（防止公开资料计数口径或字段错配）。
  it("public profile uses real approved public and social aggregates", async () => {
    userRepository.findById.mockResolvedValue(activeUser);
    userRepository.findProfileStats.mockResolvedValue({
      noteCount: 3,
      followerCount: 11,
      followingCount: 5,
      likeReceivedCount: 29,
    });

    const profile = await authService.getProfile(7);

    expect(profile.noteCount).toBe(3);
    expect(profile.followerCount).toBe(11);
    expect(profile.followingCount).toBe(5);
    expect(profile.likeReceivedCount).toBe(29);
    expect(userRepository.findProfileStats).toHaveBeenCalledWith(7);
  });

  // 测试点：注册命中邮箱唯一索引时必须翻译成 409 CONFLICT。
  // 预置：existsByEmail=false，insert 抛 23505 且 constraint=cc_user_email_key；
  // 步骤：register(...)；
  // 预期：抛 BusinessException(code=CONFLICT)。这是并发注册的正常竞态出口。
  it("maps email unique violation to conflict", async () => {
    userRepository.existsByEmail.mockResolvedValue(false);
    userRepository.insert.mockRejectedValue(
      Object.assign(new Error("duplicate key value violates unique constraint"), {
        code: "23505",
        constraint: "cc_user_email_key",
      }),
    );

    await expect(
      authService.register({
        nickname: "reader",
        email: "reader@example.com",
        password: "pass-123456",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // 测试点：主键冲突不能被伪装成「邮箱已注册」。
  // 预置：insert 抛 23505 且 constraint=cc_user_pkey（典型来源：显式 ID 播种后序列未推进）；
  // 步骤：register(...)；
  // 预期：原样抛出唯一约束错误，不产生 409。误翻译会把序列问题指向邮箱重复，
  // 让排障方向完全跑偏。
  it("does not disguise primary key violations as duplicate email", async () => {
    userRepository.existsByEmail.mockResolvedValue(false);
    const primaryKeyError = Object.assign(
      new Error("duplicate key value violates unique constraint"),
      { code: "23505", constraint: "cc_user_pkey" },
    );
    userRepository.insert.mockRejectedValue(primaryKeyError);

    await expect(
      authService.register({
        nickname: "reader",
        email: "reader@example.com",
        password: "pass-123456",
      }),
    ).rejects.toBe(primaryKeyError);
  });
});
