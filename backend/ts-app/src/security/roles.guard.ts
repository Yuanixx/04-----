/**
 * @file roles.guard.ts
 * @brief 角色守卫：比较 request.authUser.role 与 @Roles 声明集合。
 * @description 全局注册于 JwtAuthGuard 之后；未声明角色的路由放行，声明后不匹配返回 403。与 @Public 组合可实现类级 ADMIN 内的公开例外。
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Request } from "express";
import { ROLES } from "../common/decorators/roles.decorator";

/**
 * 角色授权守卫（authorization），对应 Java 的 @PreAuthorize("hasRole('ADMIN')")。
 *
 * 职责：按路由元数据声明的角色集合校验当前用户角色，不满足时抛 403。
 * 分层位置：security 模块全局守卫，在 app.module 注册且排在 JwtAuthGuard 之后。
 * 上下游协作：上游 JwtAuthGuard 已完成认证并写入 request.authUser；
 *             上游 @Roles() 装饰器把要求角色写入 handler 元数据（键 ROLES）；下游为管理员接口控制器。
 * 关键设计决策：只读 handler 级元数据、不做类级回退——角色要求必须在每个受控接口上显式标注；
 *               未标注 @Roles() 的路由一律放行（角色控制是白名单式增量收紧）。
 * 不变量：本守卫不做 token 验签，认证缺失场景依赖 authUser 为 undefined 走拒绝分支兜底。
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // 读取 @Roles() 写入的路由元数据（仅 handler 级）；未标注时 Reflector.get 返回 undefined。
    const roles = this.reflector.get<string[]>(ROLES, context.getHandler());
    // 未声明角色的路由不做角色限制，直接放行（等价 Java 无 @PreAuthorize 注解的接口）。
    if (!roles || roles.length === 0) {
      return true;
    }
    // 取上游认证守卫写入的身份；同步方法即可——全局守卫链保证 JwtAuthGuard 已先行完成填充。
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.authUser;
    // 匿名请求或角色不在允许集合：抛 403 而非 401，语义是"已认证但权限不足"，
    // 与 Spring Security 的 AccessDeniedException 对齐；401 已由上游认证守卫负责。
    if (!user || !roles.includes(user.role)) {
      throw new ForbiddenException("Access denied");
    }
    return true;
  }
}
