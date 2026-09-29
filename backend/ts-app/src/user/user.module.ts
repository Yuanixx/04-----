/**
 * @file user.module.ts
 * @brief user 模块装配：认证/用户控制器与服务、仓库的注册导出。
 * @description providers 含 AuthService/AuthSessionService/UserRepository；exports 暴露服务与仓库供 admin/social/feed 复用。
 */
import { Module } from "@nestjs/common";
import { dbProvider } from "../db/kysely";
import { redisProvider } from "../redis/redis.provider";
import { RefreshTokenStore } from "../security/refresh-token-store";
import { AuthController } from "./controller/auth.controller";
import { UserController } from "./controller/user.controller";
import { UserRepository } from "./repository/user.repository";
import { AuthSessionService } from "./service/auth-session.service";
import { AuthService } from "./service/auth.service";

/**
 * 用户模块（对应 Java user-module）。
 * 自包含提供 DB/REDIS 与 JWT/RefreshTokenStore 依赖；装配阶段协调者可在 AppModule 中统一去重。
 * JwtTokenProvider 由 AppModule 以工厂提供（读取 APP_CONFIG 密钥），本模块不再重复注册。
 */
@Module({
  controllers: [AuthController, UserController],
  providers: [
    dbProvider,
    redisProvider,
    RefreshTokenStore,
    UserRepository,
    AuthSessionService,
    AuthService,
  ],
  exports: [AuthService, AuthSessionService, UserRepository],
})
export class UserModule {}
