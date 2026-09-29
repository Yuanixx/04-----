/**
 * @file main.ts
 * @brief 应用引导入口：创建 Nest 应用、监听 AppConfig.port。
 * @description bootstrap 流程保持最小化——横切能力全部在 AppModule 元数据声明；端口来自 loadAppConfig 解析结果（默认 8082）。
 */
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { NextFunction, Request, Response } from "express";
import { AppModule } from "./app.module";
import { ValidationException } from "./common/exceptions/business-exception";
import { GlobalExceptionFilter } from "./common/filters/global-exception.filter";
import { loadAppConfig } from "./config/app-config";

/**
 * 校验管道：与 Java Bean Validation 对齐。校验失败收集字段错误明细，
 * 由 GlobalExceptionFilter 输出 400 + VALIDATION_FAILED + details。
 */
const validationPipe = new ValidationPipe({
  // transform：query/param 按 DTO 类型自动转换；whitelist：剔除未声明的字段。
  transform: true,
  whitelist: true,
  // 自定义异常工厂：每个出错字段只取第一条约束消息（与 Bean Validation
  // 单字段单消息风格一致），聚合成 details 映射交给过滤器序列化。
  exceptionFactory: (errors) => {
    const details: Record<string, string> = {};
    for (const error of errors) {
      const message = error.constraints
        ? Object.values(error.constraints)[0] ?? "invalid"
        : "invalid";
      details[error.property] = message;
    }
    return new ValidationException(details);
  },
});

/**
 * Spring 风格 CORS：allowedOriginPatterns（支持 * 通配模式）+ 固定方法集 + 凭据。
 * 无 Origin 头的请求（curl/服务端）不产生 CORS 响应头；预检 OPTIONS 返回 200。
 */
function corsMiddleware(
  allowedOriginPatterns: string[],
): (req: Request, res: Response, next: NextFunction) => void {
  // 把通配模式编译为正则：先转义所有正则元字符，再把 * 还原为 .*，
  // 使 "http://*.b.com" 这类配置能精确匹配 Origin。
  const patterns = allowedOriginPatterns.map(
    (p) =>
      new RegExp(
        "^" +
          p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") +
          "$",
      ),
  );
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    // 命中白名单才回显 CORS 头；Vary: Origin 提示缓存按 Origin 区分响应。
    if (origin && patterns.some((p) => p.test(origin))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET,POST,PUT,DELETE,OPTIONS",
      );
      res.setHeader("Access-Control-Allow-Headers", "*");
    }
    // 预检请求短路：直接 200 结束，不进入路由与业务逻辑。
    if (req.method === "OPTIONS") {
      res.status(200).end();
      return;
    }
    next();
  };
}

/** 应用启动入口：装配全局管道/过滤器并监听配置端口。 */
async function bootstrap(): Promise<void> {
  const config = loadAppConfig();
  const app = await NestFactory.create(AppModule, {
    rawBody: false,
  });
  // 中间件/管道/过滤器的注册顺序：CORS 最先处理预检，
  // 校验管道在控制器前生效，异常过滤器兜底一切未捕获异常。
  app.use(corsMiddleware(config.cors.allowedOriginPatterns));
  app.useGlobalPipes(validationPipe);
  app.useGlobalFilters(new GlobalExceptionFilter());
  await app.listen(config.port);
  console.log(`recsys-ts-app listening on :${config.port}`);
}

bootstrap().catch((err) => {
  // 启动失败（配置非法、端口占用等）必须非零退出，让容器编排感知重启。
  console.error("Failed to start recsys-ts-app:", err);
  process.exit(1);
});

// 兜底进程级异常处理：未捕获的 Promise 拒绝和同步异常不再静默吞掉，
// 记录完整堆栈后显式退出（exit 1），避免进程带着损坏状态继续服务。
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  process.exit(1);
});
