/**
 * @file page.tsx
 * @brief 登录页组件：邮箱密码表单与错误提示。
 * @description 客户端校验后调用 auth 服务登录；成功写入会话凭证并回跳来源页，失败按统一错误信封展示 message。
 */
"use client";

// 登录页通过 mode 查询参数在登录和注册表单之间切换，提交状态仅在当前表单
// 内生效。成功响应会写入 access/refresh token 与用户资料，再由路由跳转完成会话
// 建立；校验错误在提交前拦截，服务端错误保持可见。next 参数经过同源校验，
// 协议相对 URL、跨域 URL 和解析失败都回首页，避免开放重定向。

import { useState, useCallback, useEffect, type FormEvent } from "react";
import { useRouter } from "next/navigation";

/** 当前表单模式；注册和登录共享凭证字段及提交状态。 */
type Mode = "login" | "register";

// 表单字段错误信息
interface FieldErrors {
  email?: string;
  password?: string;
}

/** 从查询串提取安全的站内回跳路径；不可信值统一降级到首页。 */
function getSafeNextPath(search: string, origin: string): string {
  const requestedPath = new URLSearchParams(search).get("next");
  if (
    !requestedPath ||
    !requestedPath.startsWith("/") ||
    requestedPath.startsWith("//")
  )
    return "/";

  try {
    const target = new URL(requestedPath, origin);
    if (target.origin !== origin) return "/";
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "/";
  }
}

/** 登录/注册表单；只在真实认证响应成功后持久化会话。 */
export default function LoginPage() {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [apiError, setApiError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const router = useRouter();

  // 全局“注册”入口通过查询参数打开注册表单。
  useEffect(() => {
    const requestedMode = new URLSearchParams(window.location.search).get(
      "mode",
    );
    if (requestedMode === "register") setMode("register");
  }, []);

  // 客户端校验用于即时反馈，后端仍会执行同等或更严格的最终校验。
  const validate = useCallback((): boolean => {
    const errs: FieldErrors = {};

    if (!email.trim()) {
      errs.email = "请输入邮箱地址";
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      errs.email = "邮箱格式不正确";
    }

    if (!password) {
      errs.password = "请输入密码";
    } else if (password.length < 6) {
      errs.password = "密码至少 6 个字符";
    }

    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  }, [email, password]);

  // 表单提交，只有服务端返回真实凭证后才写入登录态并跳转。
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setApiError("");
    if (!validate()) return;

    setLoading(true);
    try {
      if (mode === "login") {
        const { authService } = await import("@/services/auth");
        const result = await authService.login({ email, password });
        localStorage.setItem("token", result.accessToken);
        localStorage.setItem("refreshToken", result.refreshToken);
        localStorage.setItem("user", JSON.stringify(result.profile));
      } else {
        // 注册模式，流程跟登录差不多，默认昵称用邮箱前缀
        const { authService } = await import("@/services/auth");
        const result = await authService.register({
          email,
          password,
          nickname: email.split("@")[0],
        });
        localStorage.setItem("token", result.accessToken);
        localStorage.setItem("refreshToken", result.refreshToken);
        localStorage.setItem("user", JSON.stringify(result.profile));
      }
      window.dispatchEvent(new Event("moment:auth-changed"));
      router.push(
        getSafeNextPath(window.location.search, window.location.origin),
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "未知错误，请稍后重试";
      setApiError(message);
    } finally {
      setLoading(false);
    }
  };

  // 切换登录/注册模式，清掉错误状态
  const switchMode = (newMode: Mode) => {
    setMode(newMode);
    setApiError("");
    setFieldErrors({});
  };

  // 用户重新输入某个字段的时候清掉这个字段的错误提示
  const clearError = (field: keyof FieldErrors) => {
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  // 根据有没有错误生成输入框样式，错误态红边框，正常态灰边框
  const inputClass = (hasError: boolean, hasTrailingControl = false) =>
    `w-full pl-10 ${hasTrailingControl ? "pr-12" : "pr-4"} py-3 text-sm rounded-md border outline-none transition-colors duration-150 placeholder:text-text-tertiary ${
      hasError
        ? "border-red-300 bg-red-50 text-red-900 focus:border-red-400 focus:ring-2 focus:ring-red-100"
        : "border-gray-200 bg-white text-text-primary focus:border-primary-400 focus:ring-2 focus:ring-primary-100 hover:border-gray-300"
    }`;

  return (
    <div className="min-h-screen bg-white flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        {/* 品牌 Logo */}
        <div className="text-center mb-10">
          <div
            className="inline-flex items-center justify-center w-10 h-10 rounded-full mx-auto mb-4"
            style={{ backgroundColor: "#4f46e5" }}
          >
            <span className="text-white font-bold text-lg">M</span>
          </div>
          <h1 className="text-xl font-semibold text-text-primary tracking-tight">
            Moment
          </h1>
        </div>

        {/* 登录注册切换 Tab */}
        <div className="flex border-b border-gray-100 mb-8">
          <button
            type="button"
            onClick={() => switchMode("login")}
            className={`flex-1 pb-3 text-sm font-medium relative transition-colors duration-150 ${
              mode === "login"
                ? "text-text-primary"
                : "text-text-tertiary hover:text-text-secondary"
            }`}
          >
            登录
            {mode === "login" && (
              <span
                className="absolute bottom-0 left-1/2 -translate-x-1/2 w-8 h-0.5 rounded-full"
                style={{ backgroundColor: "#4f46e5" }}
              />
            )}
          </button>
          <button
            type="button"
            onClick={() => switchMode("register")}
            className={`flex-1 pb-3 text-sm font-medium relative transition-colors duration-150 ${
              mode === "register"
                ? "text-text-primary"
                : "text-text-tertiary hover:text-text-secondary"
            }`}
          >
            注册
            {mode === "register" && (
              <span
                className="absolute bottom-0 left-1/2 -translate-x-1/2 w-8 h-0.5 rounded-full"
                style={{ backgroundColor: "#4f46e5" }}
              />
            )}
          </button>
        </div>

        {/* 表单 */}
        <form onSubmit={handleSubmit} className="space-y-5">
          {/* 邮箱输入框 */}
          <div>
            <label htmlFor="email" className="sr-only">
              邮箱
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                <svg
                  className="w-4 h-4 text-text-tertiary"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                  />
                </svg>
              </div>
              <input
                id="email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="请输入邮箱"
                value={email}
                onInput={(e) => {
                  setEmail(e.currentTarget.value);
                  clearError("email");
                }}
                className={inputClass(!!fieldErrors.email)}
                aria-invalid={Boolean(fieldErrors.email)}
                aria-describedby={fieldErrors.email ? "email-error" : undefined}
                autoFocus
              />
            </div>
            {fieldErrors.email && (
              <p
                id="email-error"
                className="mt-1.5 text-xs text-semantic-error flex items-center gap-1"
              >
                <svg
                  className="w-3 h-3 shrink-0"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                    clipRule="evenodd"
                  />
                </svg>
                {fieldErrors.email}
              </p>
            )}
          </div>

          {/* 密码输入框 */}
          <div>
            <label htmlFor="password" className="sr-only">
              密码
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
                <svg
                  className="w-4 h-4 text-text-tertiary"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                  />
                </svg>
              </div>
              <input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete={
                  mode === "login" ? "current-password" : "new-password"
                }
                placeholder="请输入密码"
                value={password}
                onInput={(e) => {
                  setPassword(e.currentTarget.value);
                  clearError("password");
                }}
                className={inputClass(!!fieldErrors.password, true)}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={
                  fieldErrors.password ? "password-error" : undefined
                }
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-text-tertiary transition-colors hover:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-400"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                aria-pressed={showPassword}
                aria-controls="password"
              >
                {showPassword ? (
                  <svg
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                    />
                  </svg>
                ) : (
                  <svg
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                    />
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                    />
                  </svg>
                )}
              </button>
            </div>
            {fieldErrors.password && (
              <p
                id="password-error"
                className="mt-1.5 text-xs text-semantic-error flex items-center gap-1"
              >
                <svg
                  className="w-3 h-3 shrink-0"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                  aria-hidden="true"
                >
                  <path
                    fillRule="evenodd"
                    d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                    clipRule="evenodd"
                  />
                </svg>
                {fieldErrors.password}
              </p>
            )}
          </div>

          {/* 接口错误提示 */}
          {apiError && (
            <div
              className="p-3 bg-red-50 border border-red-100 rounded-md text-sm text-semantic-error flex items-start gap-2"
              role="alert"
              aria-live="polite"
            >
              <svg
                className="w-4 h-4 mt-0.5 shrink-0"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
              <span>{apiError}</span>
            </div>
          )}

          {/* 提交按钮 */}
          <button
            type="submit"
            disabled={loading}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-primary py-3 text-sm font-medium text-white transition-all duration-150 hover:bg-primary-dark active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-primary/60"
          >
            {loading ? (
              <>
                <svg
                  className="animate-spin h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
                <span>处理中...</span>
              </>
            ) : mode === "login" ? (
              "登录"
            ) : (
              "注册"
            )}
          </button>
        </form>

        {/* 底部切换模式 */}
        <p className="text-center text-sm text-text-tertiary mt-8">
          {mode === "login" ? "还没有账号？" : "已有账号？"}
          <button
            type="button"
            onClick={() => switchMode(mode === "login" ? "register" : "login")}
            className="text-text-primary font-medium ml-1 hover:text-text-secondary transition-colors"
          >
            {mode === "login" ? "立即注册" : "去登录"}
          </button>
        </p>
      </div>
    </div>
  );
}
