/**
 * @file jwt-auth.guard.ts
 * @brief JWT 认证守卫：全局守卫，公开路由放行、受保护路由强制验签。
 * @description 合同点：①公开路由无凭证保持完全匿名（不写 authUser），无效凭证等价匿名不抛 401；②有效 token 无论路由是否公开都回填 authUser={id,role}；③claims.role 缺失兜底 "USER" 兼容历史令牌；④受保护路由无效/缺失 token 统一 401 "Authentication required"（文案与 Java 逐字一致）。
 */
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Request } from "express";
import { IS_PUBLIC } from "../common/decorators/public.decorator";
import { AuthUser } from "./auth-user";
import { JwtTokenProvider } from "./jwt-token-provider";

/**
 * 全局 JWT 鉴权守卫，对应 Java JwtAuthenticationFilter + SecurityConfig 的授权矩阵。
 * 与 Java 过滤器一致：只要 Authorization 头携带有效 access token（token_type=access）就解析并
 * 填充 request.authUser，无论路由是否公开；@Public() 路由在无 token 或 token 无效时保持匿名放行
 * （不抛 401），其余路由必须携带有效 token，否则返回 401（"Authentication required"）。
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwtTokenProvider: JwtTokenProvider,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic =
      this.reflector.get<boolean>(IS_PUBLIC, context.getHandler()) ??
      this.reflector.get<boolean>(IS_PUBLIC, context.getClass()) ??
      false;

    const request = context.switchToHttp().getRequest<Request>();
    const authUser = await this.resolveAuthUser(request);
    if (authUser) {
      request.authUser = authUser;
    }
    if (!isPublic && authUser === null) {
      throw new UnauthorizedException("Authentication required");
    }
    return true;
  }

  /**
   * 从 Authorization 头解析有效 access token；无 token 或校验失败返回 null（匿名继续，
   * 对应 Java 过滤器 catch 分支的 SecurityContextHolder.clearContext()）。
   */
  private async resolveAuthUser(request: Request): Promise<AuthUser | null> {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      return null;
    }
    const token = header.slice("Bearer ".length).trim();
    try {
      const claims = await this.jwtTokenProvider.validateAccessToken(token);
      const id = Number(claims.sub);
      if (!Number.isSafeInteger(id) || id <= 0) {
        return null;
      }
      return { id, role: claims.role?.trim() || "USER" };
    } catch {
      return null;
    }
  }
}
