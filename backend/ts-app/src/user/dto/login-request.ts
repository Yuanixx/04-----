/**
 * @file login-request.ts
 * @brief 登录请求 DTO：email/password/deviceId 校验。
 * @description deviceId 可选（缺省走 DEFAULT_DEVICE_ID 规范化）；校验文案与 Java 注解一致。
 */
import { IsNotEmpty, IsOptional } from "class-validator";

/**
 * 登录请求参数（移植自 Java LoginRequest.java）。
 * deviceId 区分多设备登录，未传时回退到 "default"。
 * 校验只保证凭据非空；账号状态、密码匹配和设备长度由服务层处理。
 */
export class LoginRequest {
  @IsNotEmpty({ message: "must not be blank" })
  email!: string;

  @IsNotEmpty({ message: "must not be blank" })
  password!: string;

  @IsOptional()
  deviceId?: string | null;
}
