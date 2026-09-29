/**
 * @file transform.interceptor.ts
 * @brief 全局响应转换拦截器：把控制器返回值包裹为 ApiResponse 成功信封。
 * @description 检测 @SkipApiWrapper 元数据跳过包裹（媒体流）；读取 @ApiMessage 自定义 message。控制器因此只返回裸 data，包裹职责集中于此处，避免双层包裹或漏包裹。
 */
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Observable, map } from "rxjs";
import { API_MESSAGE } from "../decorators/api-message.decorator";
import { SKIP_API_WRAPPER } from "../decorators/skip-api-wrapper.decorator";

/**
 * 成功响应统一包裹为 {code: 200, message, data, timestamp}，
 * 对应 Java ApiResponse.success(data) / ApiResponse.success(message, data)。
 * 自定义 message 通过 @ApiMessage() 声明；媒体流与 Actuator 等非业务响应通过 @SkipApiWrapper 跳过。
 */
@Injectable()
export class TransformInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // 跳过标记：先查 handler 方法级、再查 controller 类级元数据，
    // 方法上的 @SkipApiWrapper() 可覆盖类级默认；两者都未标注才包裹。
    const skip =
      this.reflector.get<boolean>(SKIP_API_WRAPPER, context.getHandler()) ??
      this.reflector.get<boolean>(SKIP_API_WRAPPER, context.getClass()) ??
      false;
    if (skip) {
      return next.handle();
    }
    // 自定义消息：同样方法级优先于类级，最终回退到默认 "ok"。
    const message =
      this.reflector.get<string>(API_MESSAGE, context.getHandler()) ??
      this.reflector.get<string>(API_MESSAGE, context.getClass()) ??
      "ok";
    return next.handle().pipe(
      map((data) => ({
        code: 200,
        message,
        // 控制器返回 undefined（如 void 方法）时统一转 null，
        // 保证 JSON 响应中 data 字段始终存在且可序列化。
        data: data ?? null,
        timestamp: new Date().toISOString(),
      })),
    );
  }
}
