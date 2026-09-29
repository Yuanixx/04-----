/**
 * @file global-exception.filter.ts
 * @brief 全局异常过滤器：把各类异常统一序列化为错误信封。
 * @description BusinessException 按其 status/code 输出；ValidationPipe 的 BadRequestException 转换为 400 VALIDATION_FAILED；未预期异常统一 500 INTERNAL_ERROR 并记录堆栈日志。响应形状与 Java 异常处理器逐字一致。
 */
/**
 * 全局异常过滤器：应用内所有未捕获异常的唯一出口，负责把异常翻译为
 * 与 Java GlobalExceptionHandler + Spring Security 完全一致的错误 JSON。
 * 在 main.ts 中以 useGlobalFilters 注册，优先级低于各业务层的 try/catch。
 */
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Response } from "express";
import {
  BusinessException,
  ErrorResponseBody,
  SecurityErrorBody,
  ValidationException,
} from "../exceptions/business-exception";

/**
 * 安全类错误的固定文案表：Spring Security 过滤链对 401/403 输出固定 message，
 * 不透传异常细节，避免向未认证调用者泄漏内部信息；此处硬编码保持契约一致。
 */
const SECURITY_ERROR_MESSAGES: Record<
  number,
  { code: string; message: string }
> = {
  401: { code: "UNAUTHORIZED", message: "Authentication required" },
  403: { code: "FORBIDDEN", message: "Access denied" },
};

/** HTTP 状态码 -> 业务错误码映射；未命中的状态码回退为 `HTTP_<status>` 占位。 */
const HTTP_STATUS_CODE = new Map<number, string>([
  [400, "BAD_REQUEST"],
  [401, "UNAUTHORIZED"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
  [409, "CONFLICT"],
  [429, "RATE_LIMITED"],
]);

/**
 * 全局异常过滤器：与 Java GlobalExceptionHandler + SecurityConfig 的序列化契约对齐。
 * - BusinessException -> 其携带的 HTTP 状态 + {code, message, details: null, timestamp}
 * - 校验异常 -> 400 + VALIDATION_FAILED + 字段明细
 * - 401/403（守卫抛出）-> 安全错误体 {code, message, timestamp}（无 details，与 Spring 过滤链一致）
 * - 其他 HttpException -> 按状态映射；未知异常 -> 500 INTERNAL_ERROR，不泄漏堆栈
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  // 分支按"具体 -> 通用"排列：BusinessException/ValidationException 最具体，
  // HttpException 兜底框架异常，最后 fallback 处理一切未知抛值。
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const timestamp = new Date().toISOString();

    // 业务异常：预期内失败，warn 级别即可（不触发 error 告警）。
    if (exception instanceof BusinessException) {
      console.warn(
        `Business exception: ${exception.code} - ${exception.message}`,
      );
      const body: ErrorResponseBody = {
        code: exception.code,
        message: exception.message,
        details: null,
        timestamp,
      };
      response.status(exception.status).json(body);
      return;
    }

    // 校验异常：400 + VALIDATION_FAILED，details 携带字段级错误明细。
    if (exception instanceof ValidationException) {
      const body: ErrorResponseBody = {
        code: "VALIDATION_FAILED",
        message: "Validation failed",
        details: exception.details,
        timestamp,
      };
      response.status(400).json(body);
      return;
    }

    // 守卫抛出的 401/403：使用无 details 的安全错误体，对齐 Spring 过滤链形状。
    if (
      exception instanceof UnauthorizedException ||
      exception instanceof ForbiddenException
    ) {
      const mapped = SECURITY_ERROR_MESSAGES[exception.getStatus()] ?? {
        code: "UNAUTHORIZED",
        message: "Authentication required",
      };
      const body: SecurityErrorBody = {
        code: mapped.code,
        message: mapped.message,
        timestamp,
      };
      response.status(exception.getStatus()).json(body);
      return;
    }

    // 404 特判：Nest 路由未命中时抛 NotFoundException，错误码固定 NOT_FOUND，
    // message 保留框架默认文案（如 "Cannot GET /xxx"）。
    if (exception instanceof NotFoundException) {
      const body: ErrorResponseBody = {
        code: "NOT_FOUND",
        message: exception.message,
        details: null,
        timestamp,
      };
      response.status(404).json(body);
      return;
    }

    // 其余 HttpException（如 BadRequestException）：按状态码映射错误码。
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body: ErrorResponseBody = {
        code: HTTP_STATUS_CODE.get(status) ?? `HTTP_${status}`,
        message: exception.message,
        details: null,
        timestamp,
      };
      response.status(status).json(body);
      return;
    }

    // 未知异常：全量记录（含堆栈）用于排障，但响应体只返回固定文案，
    // 不向客户端泄漏堆栈或内部细节。
    console.error("Unexpected error", exception);
    const body: ErrorResponseBody = {
      code: "INTERNAL_ERROR",
      message: "Internal server error",
      details: null,
      timestamp,
    };
    response.status(500).json(body);
  }
}
