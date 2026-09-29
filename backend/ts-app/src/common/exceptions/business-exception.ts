/**
 * @file business-exception.ts
 * @brief 业务异常及静态工厂（conflict/notFound/unauthorized/forbidden/badRequest/tooManyRequests）。
 * @description 服务层抛错的统一出口：携带 HTTP 状态码与业务错误码，GlobalExceptionFilter 按其序列化为错误信封。工厂方法固化了状态码/错误码映射，禁止在服务层手工 new HttpException 绕过契约。
 */
/**
 * 业务异常体系：服务层抛 BusinessException 工厂方法，全局过滤器按 Java 契约
 * 序列化为 `{code, message, details, timestamp}`（code 是错误码字符串而非 HTTP 状态）。
 * 错误码文本是前后端与测试的共同契约，禁止随意改名。
 */

/** 本应用用到的 HTTP 状态码常量表，避免魔法数字散落在业务代码中。 */
export const HTTP_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
} as const;

/** 携带 HTTP 状态与错误码的业务异常；工厂方法覆盖全部预期失败路径。 */
export class BusinessException extends Error {
  /** 将写出的 HTTP 状态码（如 409）。 */
  readonly status: number;
  /** 机器可读错误码（如 "CONFLICT"），前端据此做分支处理。 */
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    // 显式命名便于日志与监控按异常类型统计（Error 默认 name 是 "Error"）。
    this.name = "BusinessException";
    this.status = status;
    this.code = code;
  }

  /** 资源冲突（如重复点赞、邮箱已注册）：409 / CONFLICT。 */
  static conflict(message: string): BusinessException {
    return new BusinessException(HTTP_STATUS.CONFLICT, "CONFLICT", message);
  }

  /** 资源不存在：404 / NOT_FOUND。 */
  static notFound(message: string): BusinessException {
    return new BusinessException(HTTP_STATUS.NOT_FOUND, "NOT_FOUND", message);
  }

  /** 未认证或凭证失效：401 / UNAUTHORIZED。 */
  static unauthorized(message: string): BusinessException {
    return new BusinessException(
      HTTP_STATUS.UNAUTHORIZED,
      "UNAUTHORIZED",
      message,
    );
  }

  /** 已认证但无权限：403 / FORBIDDEN。 */
  static forbidden(message: string): BusinessException {
    return new BusinessException(HTTP_STATUS.FORBIDDEN, "FORBIDDEN", message);
  }

  /** 请求参数不合法：400 / BAD_REQUEST。 */
  static badRequest(message: string): BusinessException {
    return new BusinessException(
      HTTP_STATUS.BAD_REQUEST,
      "BAD_REQUEST",
      message,
    );
  }

  /**
   * 触发限流：429 / RATE_LIMITED。文案与错误码固定，与 Java 限流器抛出的
   * 异常保持一致，调用方无需传参。
   */
  static tooManyRequests(): BusinessException {
    return new BusinessException(
      HTTP_STATUS.TOO_MANY_REQUESTS,
      "RATE_LIMITED",
      "Too many requests",
    );
  }
}

/**
 * 参数校验失败异常：details 为 字段名 -> 首条错误消息，由 ValidationPipe
 * exceptionFactory 产生、GlobalExceptionFilter 输出 400 VALIDATION_FAILED。
 */
export class ValidationException extends Error {
  readonly details: Record<string, string>;

  constructor(details: Record<string, string>) {
    super("Validation failed");
    this.name = "ValidationException";
    this.details = details;
  }
}

/** 业务类错误响应体（含 details 字段），对应 Java GlobalExceptionHandler 的输出。 */
export interface ErrorResponseBody {
  /** 字符串错误码（如 "NOT_FOUND"、"VALIDATION_FAILED"）。 */
  code: string;
  /** 人类可读消息。 */
  message: string;
  /** 字段级错误明细；仅校验失败时有值，其余场景恒为 null。 */
  details: Record<string, string> | null;
  timestamp: string;
}

/**
 * 安全类错误响应体（无 details）：Spring Security 过滤链在认证/授权失败时
 * 输出固定形状的错误体，为对齐契约单独建模，避免多出 details 字段。
 */
export interface SecurityErrorBody {
  code: string;
  message: string;
  timestamp: string;
}
