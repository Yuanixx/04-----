import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { describe, expect, it, vi } from "vitest";
import { JwtClaims, JwtTokenProvider } from "./jwt-token-provider";
import { JwtAuthGuard } from "./jwt-auth.guard";

/**
 * JwtAuthGuard 单元测试：用真实 JwtTokenProvider（真实 HS256 签发+验签）驱动守卫，
 * 仅 Reflector 以 stub 固定 @Public() 元数据，隔离框架反射、聚焦守卫分支逻辑。
 *
 * 合同点（对应 Java JwtAuthenticationFilter 语义）：
 * 1) 过滤链无条件放行——公开路由绝不因 token 缺失/无效而抛 401；
 * 2) token 有效即填充 request.authUser={id,role}，与路由是否公开无关；
 * 3) token 缺失/无效时：公开路由匿名继续，非公开路由统一 401 "Authentication required"；
 * 4) claims.role 缺失时兜底 "USER"（宽容降级，兼容精简载荷的历史令牌）。
 */
// 测试专用密钥：只需 provider 内部自洽（签发/验签同钥），长度满足 HS256 要求即可，无安全含义。
const ACCESS_SECRET =
  "access-secret-0123456789abcdef-access-secret-0123456789abcdef";
const REFRESH_SECRET =
  "refresh-secret-0123456789abcdef-refresh-secret-0123456789abcdef";

/** 构造最小 ExecutionContext：仅暴露 http request 与 handler/class 桩，覆盖守卫的取值与元数据路径。 */
function makeContext(authorization: string | undefined): {
  context: ExecutionContext;
  request: Request;
} {
  const request = {
    headers: { authorization },
    authUser: undefined,
  } as Request;
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
  return { context, request };
}

/** 用 stub Reflector 固定 @Public() 判定结果，让每个用例显式声明路由公开性。 */
function makeGuard(
  isPublic: boolean,
  provider: JwtTokenProvider,
): JwtAuthGuard {
  const reflector = { get: () => isPublic } as unknown as Reflector;
  return new JwtAuthGuard(reflector, provider);
}

describe("JwtAuthGuard", () => {
  // 真实 provider 实例：access/refresh 密钥分离并带有效期，保证验签走完整真实路径而非 mock。
  const provider = new JwtTokenProvider(
    ACCESS_SECRET,
    REFRESH_SECRET,
    900_000,
    604_800_000,
  );

  // 测试点：无 token 访问公开路由时应直接放行且不产生任何身份。
  // 预置：isPublic=true、无 Authorization 头；步骤：canActivate；
  // 预期：resolve true 且 authUser 保持 undefined——匿名基线，防守卫误伤 permitAll。
  it("public route without token: allowed, authUser unset", async () => {
    const { context, request } = makeContext(undefined);
    const guard = makeGuard(true, provider);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    // 断言未写入任何身份：公开路由无凭证时必须保持完全匿名，不允许出现默认用户。
    expect(request.authUser).toBeUndefined();
  });

  // 测试点：公开路由携带有效 token 时也应解析并回填身份（与路由权限无关）。
  // 预置：真实签发的 ADMIN 令牌 + isPublic=true；步骤：canActivate；
  // 预期：resolve true 且 authUser={id:42, role:"ADMIN"}——结构化解析而非透传载荷。
  it("public route with valid token: allowed, authUser populated with id/role", async () => {
    const token = await provider.generateAccessToken(42, "ADMIN");
    const { context, request } = makeContext(`Bearer ${token}`);
    const guard = makeGuard(true, provider);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    // 断言身份字段精确：id 来自 sub、role 来自 claims，证明守卫做了结构化解析而非透传原始载荷。
    expect(request.authUser).toEqual({ id: 42, role: "ADMIN" });
  });

  // 测试点：claims 缺失 role 时应兜底为 "USER"（宽容降级，兼容历史令牌）。
  // 预置：仅重写验签方法返回无 role 的合法 claims；步骤：canActivate；
  // 预期：authUser={id:7, role:"USER"}——缺省不得变成 undefined 或抛错。
  it("public route with token lacking role claim: role defaults to USER", async () => {
    const stubProvider = new JwtTokenProvider(
      ACCESS_SECRET,
      REFRESH_SECRET,
      900_000,
      604_800_000,
    );
    // 只重写验签方法：模拟"签名合法但无 role 声明"的令牌，其余流程仍走真实实现。
    stubProvider.validateAccessToken = vi
      .fn()
      .mockResolvedValue({ sub: "7", token_type: "access" } as JwtClaims);
    const { context, request } = makeContext("Bearer stub-token");
    const guard = makeGuard(true, stubProvider);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    // 断言兜底值恰为 "USER"：防止实现把缺省 role 变成 undefined 或直接抛错拒绝请求。
    expect(request.authUser).toEqual({ id: 7, role: "USER" });
  });

  // 测试点：伪造 token 在公开路由不应引发 401（无效凭证等价匿名）。
  // 预置："Bearer not-a-real-jwt" + isPublic=true；步骤：canActivate；
  // 预期：resolve true 且 authUser 整体缺失——不残留半成品身份对象。
  it("public route with invalid token: allowed, authUser unset, no 401", async () => {
    const { context, request } = makeContext("Bearer not-a-real-jwt");
    const guard = makeGuard(true, provider);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    // 断言验签失败后不残留半成品身份：authUser 必须整体缺失，而非部分填充的可疑对象。
    expect(request.authUser).toBeUndefined();
  });

  // 测试点：受保护路由缺 token 时应返回 401 且文案固定为 "Authentication required"。
  // 预置：isPublic=false、无 Authorization 头；步骤：canActivate 并捕获异常；
  // 预期：UnauthorizedException、status=401、消息与 Java 契约逐字一致。
  it("non-public route without token: 401 Authentication required", async () => {
    const { context } = makeContext(undefined);
    const guard = makeGuard(false, provider);
    const err = await guard.canActivate(context).catch((e: unknown) => e);
    // 断言异常类型与状态码：必须是 Nest 标准 401，交由全局过滤器按契约序列化响应体。
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
    // 断言固定文案 "Authentication required"：与 Java 契约逐字一致，改动即破坏客户端兼容。
    expect((err as UnauthorizedException).message).toBe(
      "Authentication required",
    );
  });

  // 测试点：受保护路由携带无效 token 时应同样 401（验签失败不得降级为匿名放行）。
  // 预置："Bearer not-a-real-jwt" + isPublic=false；步骤：canActivate 并捕获；
  // 预期：UnauthorizedException/401/"Authentication required"——与缺 token 不可区分。
  it("non-public route with invalid token: 401 Authentication required", async () => {
    const { context } = makeContext("Bearer not-a-real-jwt");
    const guard = makeGuard(false, provider);
    const err = await guard.canActivate(context).catch((e: unknown) => e);
    // 断言与缺 token 场景同构：对受保护路由而言，无效凭证与无凭证必须不可区分。
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).getStatus()).toBe(401);
    expect((err as UnauthorizedException).message).toBe(
      "Authentication required",
    );
  });

  // 测试点：有效 token 通过受保护路由时应精确回填身份（认证主路径正向断言）。
  // 预置：真实签发的 USER 令牌 + isPublic=false；步骤：canActivate；
  // 预期：resolve true 且 authUser={id:7, role:"USER"}——多字段/少字段/类型漂移均视为契约破坏。
  it("non-public route with valid token: allowed, authUser populated", async () => {
    const token = await provider.generateAccessToken(7, "USER");
    const { context, request } = makeContext(`Bearer ${token}`);
    const guard = makeGuard(false, provider);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    // 断言 authUser 与签发身份严格相等：多字段/少字段/类型漂移均视为契约破坏。
    expect(request.authUser).toEqual({ id: 7, role: "USER" });
  });
});
