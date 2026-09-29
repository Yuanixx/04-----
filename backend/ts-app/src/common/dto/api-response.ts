/**
 * @file api-response.ts
 * @brief 统一成功响应信封 {code,message,data,timestamp} 的类型与构造工具。
 * @description 全局 TransformInterceptor 把控制器裸 data 包裹为本结构；错误路径由 GlobalExceptionFilter 输出同构信封。前后端与 Java 基线共享该契约，字段增删即破坏客户端兼容。
 */
/**
 * 统一响应包裹契约：所有业务接口由全局 TransformInterceptor 自动包成
 * `{code, message, data, timestamp}`，控制器只返回裸 data；错误路径由
 * GlobalExceptionFilter 用同一结构输出。字段命名与 Java 端保持一致，前端依赖此结构。
 */

/** 成功响应体：code 固定 200，message 默认 "ok"，timestamp 为 ISO-8601 字符串。 */
export interface ApiResponse<T> {
  /** 业务状态码：成功恒为 200，与 HTTP 状态码解耦（沿用 Java 契约）。 */
  code: number;
  /** 人类可读提示；默认 "ok"，可用 @ApiMessage() 按接口覆盖。 */
  message: string;
  /** 控制器返回的业务数据本体；无数据时序列化为 null。 */
  data: T;
  /** 响应生成时刻（ISO-8601 UTC），便于客户端对时与排障。 */
  timestamp: string;
}

/** 构造默认成功响应（message 固定 "ok"），字段值与拦截器包裹逻辑保持一致。 */
export function success<T>(data: T): ApiResponse<T> {
  return {
    code: 200,
    message: "ok",
    data,
    timestamp: new Date().toISOString(),
  };
}

/** 构造带自定义提示的成功响应（对应 Java ApiResponse.success(message, data)）。 */
export function successWithMessage<T>(
  message: string,
  data: T,
): ApiResponse<T> {
  return { code: 200, message, data, timestamp: new Date().toISOString() };
}

/** 构造错误响应体：data 恒为 null，code/message 由调用方（异常过滤器）给出。 */
export function errorResponse(
  code: number,
  message: string,
): ApiResponse<null> {
  return { code, message, data: null, timestamp: new Date().toISOString() };
}
