/**
 * @file auth-user.ts
 * @brief 认证用户类型 AuthUser：request.authUser 的结构声明。
 * @description {id, role} 结构由守卫验签后回填；多字段/少字段/类型漂移均视为契约破坏（有测试锁定）。
 */
import { Request } from "express";

/**
 * 认证身份模型与 Express Request 类型扩充（security 模块的基础契约文件）。
 *
 * 职责：① 定义鉴权成功后随请求传递的最小用户身份结构 AuthUser；
 *       ② 通过声明合并为全局 Express.Request 增加 authUser 可选字段。
 * 分层位置：security 模块最底层，无业务依赖，被本模块守卫与所有控制器引用。
 * 上下游协作：上游 JwtAuthGuard 验签 access token 后写入 request.authUser；
 *             下游 RolesGuard 读取 role 做授权判定，控制器读取 id 取当前用户。
 * 关键设计决策：只保留 id/role 两个字段——身份在请求生命周期内不可变，
 *               敏感数据（密码哈希、手机号等）禁止进入请求上下文。
 * 约束：authUser 是可选字段，匿名请求（@Public 路由或 token 无效）下保持 undefined，
 *       所有读取方必须显式判空，类型系统不会替你排除匿名场景。
 */

/** 已认证用户身份：由 JwtAuthGuard 写入 request.authUser，请求处理期间视为只读快照。 */
export interface AuthUser {
  /** 用户主键（users.id），来源于 access token 的 sub 声明；守卫已保证为正安全整数。 */
  id: number;
  /** 角色标识（如 "USER"/"ADMIN"）；token 缺失 role 声明时由守卫兜底为 "USER"。 */
  role: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /**
       * 当前请求的认证身份（可选）：JwtAuthGuard 在 Bearer token 验签通过时填充；
       * 匿名请求保持 undefined，RolesGuard 与控制器据此区分登录态。
       */
      authUser?: AuthUser;
    }
  }
}

/**
 * 空导出占位：强制本文件被编译器视为 ES Module，declare global 的接口合并才能生效；
 * 删除它会导致 Request 扩充静默失效（表现为各处访问 authUser 报类型错误）。
 */
export {};
