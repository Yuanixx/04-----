/**
 * @file auth.ts
 * @brief 认证 API 服务：注册/登录/刷新/登出/资料的请求函数。
 * @description 对应后端 /auth 端点族；成功响应解包 data 返回双令牌与用户投影，失败透出统一业务错误。
 */
// 认证 service 只描述 `/auth/*` 与 `/users/*` 的真实网络契约，不直接持久化 token，
// 也不制造 mock 会话。调用方在登录/注册成功后统一写入凭证；失败会向上传播，
// 让页面保留当前表单并显示错误。资料更新使用 Java 控制器要求的 query 参数。

import { api } from "./api";

export interface AuthResponse {
  userId: number;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  profile: UserProfile;
}

/** 用户公开资料，不带敏感字段。 */
export interface UserProfile {
  id: number;
  nickname: string;
  avatarUrl: string | null;
  bio: string;
  role: string;
  gender?: "MALE" | "FEMALE" | "UNKNOWN" | string;
  status?: "ACTIVE" | "BANNED" | string;
  noteCount?: number;
  followerCount?: number;
  followingCount?: number;
  likeReceivedCount?: number;
  createdAt?: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  nickname: string;
}

/** deviceId 可选，用于多设备登录管理。 */
export interface LoginRequest {
  email: string;
  password: string;
  deviceId?: string;
}

export const authService = {
  login: (data: LoginRequest) => api.post<AuthResponse>("/auth/login", data),

  // 注册成功即返回登录凭证，无需客户端再发起一次登录
  register: (data: RegisterRequest) =>
    api.post<AuthResponse>("/auth/register", data),

  refreshToken: (refreshToken: string) =>
    api.post<AuthResponse>("/auth/refresh", { refreshToken }),

  getProfile: (userId: number) =>
    api.get<UserProfile>(`/users/${userId}/profile`),

  updateProfile: (data: {
    nickname?: string;
    bio?: string;
    gender?: string;
  }) => {
    const params = new URLSearchParams();
    if (data.nickname !== undefined) params.set("nickname", data.nickname);
    if (data.bio !== undefined) params.set("bio", data.bio);
    if (data.gender !== undefined) params.set("gender", data.gender);
    const query = params.toString();
    return api.put<UserProfile>(`/users/me${query ? `?${query}` : ""}`);
  },

  // 通知后端吊销当前 token；本地凭证由 401 处理链路统一清理
  logout: () => api.post<void>("/auth/logout"),
};
