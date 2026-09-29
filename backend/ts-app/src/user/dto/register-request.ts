/**
 * @file register-request.ts
 * @brief 注册请求 DTO：昵称/邮箱/密码/可选设备校验。
 * @description 密码强度与邮箱格式校验镜像 Java 注解 message；重复邮箱/手机号由服务层以 409 拒绝。
 */
import { IsEmail, IsNotEmpty, MaxLength, MinLength } from "class-validator";

/**
 * 注册请求参数（移植自 Java RegisterRequest.java）。
 * nickname 限 2~50 字符，email 过格式校验，password 明文传入、服务层 BCrypt 加密后再存库。
 * DTO 不查询唯一性或开启事务；并发冲突最终由数据库唯一约束保护。
 */
export class RegisterRequest {
  @IsNotEmpty({ message: "must not be blank" })
  @MinLength(2, { message: "size must be between 2 and 50" })
  @MaxLength(50, { message: "size must be between 2 and 50" })
  nickname!: string;

  @IsNotEmpty({ message: "must not be blank" })
  @IsEmail({}, { message: "must be a well-formed email address" })
  email!: string;

  @IsNotEmpty({ message: "must not be blank" })
  @MinLength(6, { message: "size must be between 6 and 100" })
  @MaxLength(100, { message: "size must be between 6 and 100" })
  password!: string;
}
