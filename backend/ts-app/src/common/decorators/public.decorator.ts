/**
 * @file public.decorator.ts
 * @brief @Public 装饰器：标记免认证路由，JwtAuthGuard 据此放行。
 * @description 定义 IS_PUBLIC 元数据键与装饰器；守卫经 Reflector 读取该元数据决定是否跳过验签。公开路由无凭证时保持完全匿名（不写 authUser），无效凭证等价匿名而不抛 401。
 */
/**
 * 公开路由标记装饰器：声明某接口无需 JWT 认证即可访问。
 *
 * 背景：JwtAuthGuard 是全局守卫（app.module 中以 APP_GUARD 注册），默认拦截
 * 所有路由并校验 Bearer Token；登录、注册、健康检查等匿名接口用 @Public()
 * 声明豁免，等价于 Java SecurityConfig 里 permitAll() 匹配器放行的路径集合。
 */
import { SetMetadata } from "@nestjs/common";

/** 写入路由元数据的键名；JwtAuthGuard 据此判断是否跳过认证流程。 */
export const IS_PUBLIC = "isPublic";

/** 标记无需认证的路由（对应 Java SecurityConfig 中的 permitAll 匹配器）。 */
export const Public = () => SetMetadata(IS_PUBLIC, true);
