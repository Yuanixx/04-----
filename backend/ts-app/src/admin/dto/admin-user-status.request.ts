/**
 * @file admin-user-status.request.ts
 * @brief 管理端修改用户状态的请求 DTO。
 * @description 携带目标状态（ACTIVE/BANNED 等）并经 class-validator 白名单校验；非法值在进入服务层前被全局 ValidationPipe 以 400 VALIDATION_FAILED 拒绝，错误文案与 Java 注解 message 保持一致。
 */
import { IsNotEmpty, Matches } from "class-validator";

/**
 * 管理端封禁或解封请求。Bean Validation 只接受 ACTIVE/BANNED（大小写不敏感）；
 * 服务层会再次规范化并阻止管理员封禁自身。封禁后的 refresh-token 撤销由 mutation service 定义。
 */
export class AdminUserStatusRequest {
  // 正则锚定整串（^...$）且忽略大小写，只放行 ACTIVE/BANNED 两种字面量；
  // 其余输入在全局 ValidationPipe 阶段直接 400 VALIDATION_FAILED，不进入服务层。
  @IsNotEmpty({ message: "status is required" })
  @Matches(/^(ACTIVE|BANNED)$/i, { message: "unsupported user status" })
  /**
   * 目标账号状态：
   * - ACTIVE：解封，恢复正常登录与内容访问；
   * - BANNED：封禁，服务层会同步撤销该用户全部 refresh token 使其立即下线。
   */
  status!: string;
}
