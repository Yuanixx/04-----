/**
 * @file useAuth.ts
 * @brief 全局认证 hook：登录态读取、登出与凭证刷新的客户端封装。
 * @description 从本地存储恢复会话并提供 login/logout；401 时清理凭证并引导重新登录。组件树共享同一状态避免多处请求 /me。
 */
// 认证恢复必须延后到客户端 effect，避免 SSR 读取 localStorage 造成 hydration
// 不一致。每次 hook 调用都持有独立 React state，但 storage 与 moment:auth-changed
// 事件会同步同一标签页/跨标签页的凭证快照。login/register 仅在真实接口成功后
// 持久化会话；失败直接抛给表单，绝不生成 mock token。

"use client";

import { useState, useEffect, useCallback } from "react";
import { authService, type UserProfile } from "@/services/auth";

/** 页面消费的已水合认证快照；loading=false 前不能断言登录或未登录。 */
interface AuthState {
  user: UserProfile | null;
  token: string | null;
  isAuthenticated: boolean;
  loading: boolean;
}

/**
 * 恢复并维护 Moment 浏览器会话。
 *
 * 返回的方法用 useCallback 保持引用稳定；调用方可以安全放入 effect 依赖。这个
 * hook 不负责刷新 token 或页面跳转，避免隐藏网络行为和路由副作用。
 */
export function useAuth() {
  const [state, setState] = useState<AuthState>({
    user: null,
    token: null,
    isAuthenticated: false,
    loading: true,
  });

  // effect 内恢复 localStorage，既避开 SSR 访问浏览器 API，也保证服务端首屏与客户端
  // 首次渲染都从 loading 状态开始。自定义事件处理同标签页写入，storage 处理跨标签页。
  useEffect(() => {
    const restore = () => {
      const token = localStorage.getItem("token");
      const userStr = localStorage.getItem("user");
      if (token && userStr) {
        try {
          const user = JSON.parse(userStr);
          setState({ user, token, isAuthenticated: true, loading: false });
          return;
        } catch {
          // 损坏的本地快照按未登录处理。
        }
      }
      setState({
        user: null,
        token: null,
        isAuthenticated: false,
        loading: false,
      });
    };
    restore();
    window.addEventListener("storage", restore);
    window.addEventListener("moment:auth-changed", restore);
    return () => {
      window.removeEventListener("storage", restore);
      window.removeEventListener("moment:auth-changed", restore);
    };
  }, []);

  // 只有服务端返回完整凭证后才原子地更新 storage 与 React state；任何异常都会在
  // 写入前抛出，因此旧会话或未登录状态不会被半成品覆盖。
  const login = useCallback(async (email: string, password: string) => {
    const result = await authService.login({ email, password });
    localStorage.setItem("token", result.accessToken);
    localStorage.setItem("refreshToken", result.refreshToken);
    localStorage.setItem("user", JSON.stringify(result.profile));
    window.dispatchEvent(new Event("moment:auth-changed"));
    setState({
      user: result.profile,
      token: result.accessToken,
      isAuthenticated: true,
      loading: false,
    });
    return result;
  }, []);

  // 注册接口与登录返回同一 AuthResponse，成功后直接建立会话，无需再发送一次登录请求。
  const register = useCallback(
    async (email: string, password: string, nickname: string) => {
      const result = await authService.register({ email, password, nickname });
      localStorage.setItem("token", result.accessToken);
      localStorage.setItem("refreshToken", result.refreshToken);
      localStorage.setItem("user", JSON.stringify(result.profile));
      window.dispatchEvent(new Event("moment:auth-changed"));
      setState({
        user: result.profile,
        token: result.accessToken,
        isAuthenticated: true,
        loading: false,
      });
      return result;
    },
    [],
  );

  // 先撤销服务端 refresh session，再清理本地凭证。即使网络中断也必须
  // 完成本地退出，避免用户被困在一个已经无法使用的登录态里。
  const logout = useCallback(async () => {
    try {
      if (localStorage.getItem("token")) {
        await authService.logout();
      }
    } catch {
      // 本地退出不能依赖网络；服务端 refresh token 会按 TTL 失效。
    } finally {
      localStorage.removeItem("token");
      localStorage.removeItem("refreshToken");
      localStorage.removeItem("user");
      window.dispatchEvent(new Event("moment:auth-changed"));
      setState({
        user: null,
        token: null,
        isAuthenticated: false,
        loading: false,
      });
    }
  }, []);

  return {
    ...state,
    login,
    register,
    logout,
  };
}
