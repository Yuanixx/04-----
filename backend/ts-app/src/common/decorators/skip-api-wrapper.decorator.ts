/**
 * @file skip-api-wrapper.decorator.ts
 * @brief @SkipApiWrapper 装饰器：标记端点跳过 ApiResponse 统一包裹。
 * @description 媒体流等二进制响应不能被 JSON 信封包裹，TransformInterceptor 检测该元数据后直接透传原始响应。仅元数据声明，无副作用。
 */
/**
 * 跳过统一包裹装饰器：声明该接口的返回值原样输出，不经 TransformInterceptor 包裹。
 *
 * 使用场景：图片/视频媒体流、Actuator 健康检查等非业务响应——响应体不是 JSON
 * 业务数据，强行包一层 {code, message, data} 会破坏协议格式。拦截器会同时检查
 * handler 方法与 controller 类上的此标记，任一命中即跳过包裹。
 */
import { SetMetadata } from "@nestjs/common";

/** 写入路由元数据的键名；TransformInterceptor 据此决定是否跳过 ApiResponse 包裹。 */
export const SKIP_API_WRAPPER = "skipApiWrapper";

/** 标记不使用 ApiResponse 包裹的响应（媒体流、Actuator 等非业务响应）。 */
export const SkipApiWrapper = () => SetMetadata(SKIP_API_WRAPPER, true);
