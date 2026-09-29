/**
 * @file health.module.ts
 * @brief 健康检查模块：actuator/health/liveness/readiness 端点与探针组。
 * @description 类级 @Public + @SkipApiWrapper 双标记——探针必须免认证且不被 ApiResponse 包裹，否则被守卫/拦截器改写破坏探针协议。三端点恒返 {status:"UP"}；ES 开关默认关闭对应 ${APP_ELASTICSEARCH_ENABLED:false}。
 */
import { Controller, Get, Module } from "@nestjs/common";
import { Public } from "../common/decorators/public.decorator";
import { SkipApiWrapper } from "../common/decorators/skip-api-wrapper.decorator";

/**
 * Actuator 兼容健康端点。与 Spring Boot Actuator 对齐：
 * 非业务响应、不经过 ApiResponse 包裹；探针组返回标准 {"status":"UP"}。
 */
// 类级 @Public：健康检查供负载均衡/K8s 探针匿名调用，免 JWT 认证；
// 类级 @SkipApiWrapper：响应体原样输出，不包 {code,message,data} 外壳。
@Controller("actuator")
@Public()
@SkipApiWrapper()
export class HealthController {
  /** 总健康检查：固定返回 UP（本应用未探测下游依赖）。 */
  @Get("health")
  health(): { status: string } {
    return { status: "UP" };
  }

  /** 存活探针（liveness）：进程能响应即视为存活，失败会触发容器重启。 */
  @Get("health/liveness")
  liveness(): { status: string } {
    return { status: "UP" };
  }

  /** 就绪探针（readiness）：此处实现与 liveness 相同，恒返回 UP。 */
  @Get("health/readiness")
  readiness(): { status: string } {
    return { status: "UP" };
  }
}

/** 健康模块：仅注册控制器，无独立 provider。 */
@Module({ controllers: [HealthController] })
export class HealthModule {}
