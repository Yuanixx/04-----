import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../config/app-config";
import { IS_PUBLIC } from "../common/decorators/public.decorator";
import { SKIP_API_WRAPPER } from "../common/decorators/skip-api-wrapper.decorator";
import { HealthController } from "./health.module";

/**
 * 移植自 HealthEndpointTest（Java 侧 tests/java/app/.../health/HealthEndpointTest.java，
 * 该目录已随 Java 版删除，以下为其行为基线记录）。
 * Java 侧通过解析 application.yml 断言 Actuator 暴露与生产开关；TS 侧对应断言
 * 路由暴露（health/info 类端点）、探针组返回 UP、免认证与免 ApiResponse 包裹，
 * 以及 ES 健康默认关闭（对应 ${APP_ELASTICSEARCH_ENABLED:false}）。open-in-view
 * 为 JPA 专有开关，TS 无对应概念，不移植。
 */
describe("HealthEndpoint", () => {
  // 测试点：健康端点应暴露 actuator 路由、探针返回 UP、免认证免包裹，且 ES 默认关闭。
  // 预置：直接实例化 HealthController（不起 HTTP 服务）+ 最小合法环境；
  // 步骤：读 Reflect 元数据断言路由路径，直调三个方法，再解析两份配置；
  // 预期：路由为 actuator/health/health/liveness/health/readiness、三者均
  // {status:"UP"}、IS_PUBLIC 与 SKIP_API_WRAPPER 元数据为 true、
  // elasticsearch.enabled 默认 false 且显式 "true" 时开启。
  it("exposes actuator health/probes returning UP and keeps production switches", () => {
    // 不起 HTTP 服务：直接读 Nest 装饰器写入的 Reflect 元数据断言路由路径，
    // 再直调方法验证响应体——编译期装配错误在此即可暴露。
    const controller = new HealthController();

    expect(Reflect.getMetadata("path", HealthController)).toBe("actuator");
    expect(Reflect.getMetadata("path", HealthController.prototype.health)).toBe(
      "health",
    );
    expect(
      Reflect.getMetadata("path", HealthController.prototype.liveness),
    ).toBe("health/liveness");
    expect(
      Reflect.getMetadata("path", HealthController.prototype.readiness),
    ).toBe("health/readiness");

    expect(controller.health()).toEqual({ status: "UP" });
    expect(controller.liveness()).toEqual({ status: "UP" });
    expect(controller.readiness()).toEqual({ status: "UP" });

    // 类级元数据必须带免认证与免包裹标记，否则探针会被守卫/拦截器改写。
    expect(Reflect.getMetadata(IS_PUBLIC, HealthController)).toBe(true);
    expect(Reflect.getMetadata(SKIP_API_WRAPPER, HealthController)).toBe(true);

    // ES 开关默认关闭、显式 "true" 时开启（对应 Java 的 ${APP_ELASTICSEARCH_ENABLED:false}）。
    const config = loadAppConfig({
      JWT_ACCESS_SECRET: "a".repeat(64),
      JWT_REFRESH_SECRET: "b".repeat(64),
    });
    expect(config.elasticsearch.enabled).toBe(false);
    expect(
      loadAppConfig({
        JWT_ACCESS_SECRET: "a".repeat(64),
        JWT_REFRESH_SECRET: "b".repeat(64),
        APP_ELASTICSEARCH_ENABLED: "true",
      }).elasticsearch.enabled,
    ).toBe(true);
  });
});
