/**
 * @file api-message.decorator.ts
 * @brief @ApiMessage 装饰器：为端点附加自定义成功消息元数据。
 * @description 以 SetMetadata 写入消息键，TransformInterceptor 读取后填充 ApiResponse.message；未标注时默认 "ok"。纯元数据声明，无运行时副作用。
 */
/**
 * 自定义成功消息装饰器：为单个接口声明统一响应体中的 message 字段。
 *
 * 背景：全局 TransformInterceptor 会把控制器返回值自动包裹成
 * {code, message, data, timestamp}，message 默认固定为 "ok"；当接口需要返回
 * 业务语义化提示（对应 Java 侧 ApiResponse.success("xxx", data) 的第一参数）时，
 * 在 handler 方法或 controller 类上标注 @ApiMessage("...") 即可覆盖默认值。
 * 本文件属于 common 层装饰器，被 transform.interceptor.ts 消费。
 */
import { SetMetadata } from "@nestjs/common";

/** 写入路由元数据的键名；TransformInterceptor 通过 Reflector 以此键读取自定义消息。 */
export const API_MESSAGE = "apiMessage";

/** 指定成功响应的自定义 message（对应 Java ApiResponse.success("xxx", data)）。 */
export const ApiMessage = (message: string) =>
  SetMetadata(API_MESSAGE, message);
