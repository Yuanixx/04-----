/**
 * @file auth-response.ts
 * @brief 认证响应 DTO：双令牌 + 过期秒数 + 用户投影。
 * @description login/refresh 共用的出参契约；expiresIn 为 access 有效期秒数，refreshToken 仅此一次明文返回。
 */
/**
 * 认证响应（移植自 Java AuthResponse.java）。
 * expiresIn 单位是秒，表示 access token 签发时配置的有效时长。
 * 该 DTO 携带敏感令牌，禁止缓存或日志打印。
 */
export interface UserProfile {
  id: number;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  role: string;
}

export interface AuthResponse {
  userId: number;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  profile: UserProfile;
}
