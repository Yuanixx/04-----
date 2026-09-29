import { beforeEach, describe, expect, it, vi } from "vitest";
import { BusinessException } from "../../common/exceptions/business-exception";
import { type JwtTokenProvider } from "../../security/jwt-token-provider";
import { type RefreshTokenStore } from "../../security/refresh-token-store";
import type { User } from "../domain/user";
import { UserRepository } from "../repository/user.repository";
import { AuthSessionService } from "./auth-session.service";

/**
 * AuthSessionService 单元测试（移植自 AuthSessionServiceTest.java 的 2 个用例）。
 * 验证登录签发的串行化不变量：只有在用户行锁内再次确认 ACTIVE 后才能保存 refresh session。
 *
 * 合同点：
 * 1) 时序不变量——findByIdForUpdate（SELECT ... FOR UPDATE）必须先于 refreshTokenStore.save；
 * 2) 会话载荷契约——save 收到 (userId, 规范化 deviceId, refresh token, 过期毫秒)，与本次签发同源；
 * 3) 封禁拒绝——锁内复检发现 BANNED 抛 403，且绝不能产生 refresh session 落 Redis 的副作用。
 */
describe("AuthSessionService", () => {
  let userRepository: Record<string, ReturnType<typeof vi.fn>>;
  let tokenProvider: Record<string, ReturnType<typeof vi.fn>>;
  let refreshTokenStore: Record<string, ReturnType<typeof vi.fn>>;
  let service: AuthSessionService;
  let activeUser: User;

  beforeEach(() => {
    // 预置全部方法桩：与 UserRepository 接口一一对应，各用例按需 mockResolvedValue 即可。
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
    service = new AuthSessionService(
      userRepository as unknown as UserRepository,
      tokenProvider as unknown as JwtTokenProvider,
      refreshTokenStore as unknown as RefreshTokenStore,
    );
    // 标准 ACTIVE 用户夹具：status 是两个用例的分叉点，其余字段仅为满足 User 完整形状。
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

  // 测试点：issueLogin 应在带锁用户读取之后保存会话，并返回同一次签发的令牌。
  // 预置：ACTIVE 用户 + 令牌提供器编排（access/refresh/TTL=123000）；
  // 步骤：issueLogin(7, "browser-a") 后检查时序与载荷；
  // 预期：findByIdForUpdate 先于 save（锁内复检才有意义）、返回令牌与签发值同源、
  // save 收到 (7, "browser-a", "refresh", 123000) 四元组。
  it("issue login rechecks status under lock before saving session", async () => {
    userRepository.findByIdForUpdate.mockResolvedValue(activeUser);
    refreshTokenStore.canonicalDeviceId.mockReturnValue("browser-a");
    tokenProvider.generateAccessToken.mockResolvedValue("access");
    tokenProvider.generateRefreshToken.mockResolvedValue("refresh");
    tokenProvider.getRefreshExpirationMs.mockReturnValue(123_000);

    const result = await service.issueLogin(7, "browser-a");

    // 断言返回令牌与 mock 签发值同源：service 必须透传 provider 结果，不得二次生成或改写。
    expect(result.accessToken).toBe("access");
    expect(result.refreshToken).toBe("refresh");
    // 核心时序断言：锁内读用户先于保存会话——若乱序，密码校验后的封禁复检将失去行锁保护。
    expect(
      userRepository.findByIdForUpdate.mock.invocationCallOrder[0],
    ).toBeLessThan(refreshTokenStore.save.mock.invocationCallOrder[0]);
    // 断言会话四元组精确匹配：userId/deviceId/token/TTL 毫秒任一错位都会导致续期或登出异常。
    expect(refreshTokenStore.save).toHaveBeenCalledWith(
      7,
      "browser-a",
      "refresh",
      123_000,
    );
  });

  // 测试点：issueLogin 在锁内复检发现 BANNED 时应拒绝且不落任何 refresh session。
  // 预置：activeUser.status 就地改为 BANNED（模拟验密后、加锁前被封禁的竞态）；
  // 步骤：issueLogin 并捕获异常；
  // 预期：403 BusinessException（对齐 Java 契约，区别于 401）、save 未被调用
  // （封禁后不得凭残留令牌续期）。
  it("issue login rejects account banned after password check", async () => {
    // 就地篡改状态：模拟"密码校验通过后、加锁读取前被管理员封禁"的竞态窗口。
    activeUser.status = "BANNED";
    userRepository.findByIdForUpdate.mockResolvedValue(activeUser);

    // 用 catch 捕获异常对象再断言，避免 expect 内直接抛出而丢失对异常类型的精细校验。
    const error = await service
      .issueLogin(7, "browser-a")
      .catch((e: unknown) => e);

    // 断言异常类型与状态码：403 Forbidden 对齐 Java 契约（区别于未认证的 401）。
    expect(error).toBeInstanceOf(BusinessException);
    expect((error as BusinessException).status).toBe(403);
    // 断言无副作用：封禁账号绝不能留下 refresh session，否则封禁后仍可凭令牌续期。
    expect(refreshTokenStore.save).not.toHaveBeenCalled();
  });
});
