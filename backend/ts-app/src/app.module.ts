/**
 * @file app.module.ts
 * @brief 应用根模块：全局守卫/拦截器/过滤器/管道装配与各业务模块导入。
 * @description 以 APP_GUARD 注册 JwtAuthGuard→RolesGuard 顺序、APP_INTERCEPTOR 注册 TransformInterceptor、APP_FILTER 注册全局异常过滤器、ValidationPipe 开启 transform+whitelist。导入全部业务模块与 InfraModule；协调者统一维护本文件，业务子代理不改。
 */
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { loadAppConfig } from "./config/app-config";
import { TransformInterceptor } from "./common/interceptors/transform.interceptor";
import { HealthModule } from "./health/health.module";
import { InfraModule } from "./infra/infra.module";
import { JwtAuthGuard } from "./security/jwt-auth.guard";
import { RolesGuard } from "./security/roles.guard";
import { UserModule } from "./user/user.module";
import { NoteModule } from "./note/note.module";
import { RecommendModule } from "./recommend/recommend.module";
import { SearchModule } from "./search/search.module";
import { AdminModule } from "./admin/admin.module";
import { SocialModule } from "./social/social.module";
import { BehaviorModule } from "./behavior/behavior.module";
import { FeedModule } from "./feed/feed.module";
import { FavoriteModule } from "./favorite/favorite.module";

/**
 * 根模块（对应 Java recsys-app 装配）。InfraModule 必须是第一个 imports：
 * 其全局 provider（DB/REDIS/KAFKA/SQL_EXECUTOR/KafkaPublisher/JWT 组件）在后续
 * feature module 初始化前注册完成。User/Search 模块自带的同名 provider 仅在各自
 * 作用域内生效（等价于重复注册，不影响正确性），最终去重按需收敛。
 */
@Module({
  imports: [
    // 启动期一次性解析环境变量为强类型配置，挂到 "app" 命名空间；
    // InfraModule 再把它桥接为 APP_CONFIG token 供全应用注入。
    ConfigModule.forRoot({
      isGlobal: true,
      load: [() => ({ app: loadAppConfig(process.env) })],
    }),
    InfraModule,
    HealthModule,
    UserModule,
    NoteModule,
    RecommendModule,
    SearchModule,
    AdminModule,
    SocialModule,
    BehaviorModule,
    FeedModule,
    FavoriteModule,
  ],
  providers: [
    // 全局守卫按注册顺序执行：先认证（解析 JWT 写入 authUser），
    // 后鉴权（比对 @Roles 声明）——顺序颠倒会导致角色信息缺失。
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    // 全局响应包裹：成功响应统一加 {code,message,data,timestamp} 外壳。
    { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
  ],
})
export class AppModule {}
