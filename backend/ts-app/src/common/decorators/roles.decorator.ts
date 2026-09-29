/**
 * @file roles.decorator.ts
 * @brief @Roles 装饰器：声明端点所需角色集合，RolesGuard 据此鉴权。
 * @description 以 SetMetadata 写入角色数组；RolesGuard 比较 request.authUser.role 与声明集合，不匹配返回 403。与 @Public 组合时可覆盖类级限制。
 */
/**
 * 角色授权装饰器：声明访问某接口所需的角色集合。
 *
 * 背景：RolesGuard 是全局守卫，在 app.module 中注册于 JwtAuthGuard 之后，
 * 执行顺序上认证先行——request.authUser 已由认证守卫写入 {id, role}；
 * 本装饰器只负责把要求的角色写入路由元数据（handler 级），等价于 Java 的
 * @PreAuthorize("hasRole('ADMIN')")。未标注的接口不做角色限制。
 */
import { SetMetadata } from "@nestjs/common";

/** 写入路由元数据的键名；RolesGuard 据此取出角色数组并与 authUser.role 比对。 */
export const ROLES = "roles";

/** 标记路由要求的角色（对应 @PreAuthorize("hasRole('ADMIN')")）。 */
export const Roles = (...roles: string[]) => SetMetadata(ROLES, roles);
