/**
 * @file api.ts
 * @brief HTTP 客户端封装：fetch 包装、ApiResponse 信封解包与错误归一。
 * @description 统一注入基址与凭证头；非 2xx 或 code!=200 抛出携带 message 的业务错误供 UI 展示。超时与网络错误归一为可读文案。
 */
import { getApiBase } from "@/lib/api-base";

// ApiClient 是所有 service 的传输边界：请求前统一拼接 API 基址、JSON 头和 JWT，
// 请求后校验 HTTP 状态及业务 code。网络错误和业务错误会原样抛出，由页面层决定
// 是否显示降级数据；401 会同步清除三项本地凭证，避免后续请求继续携带失效身份。
// request 不接受伪造的 X-User-Id，身份始终以 Authorization 为准。

const API_BASE = getApiBase();

/** 默认请求超时：后端挂起时不能无限等待，统一按网络错误文案暴露（TS-09 兜底）。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** Java/Go/Rust 共享的成功响应信封。 */
interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
  timestamp: string | number;
}

/** cursor 分页的前端通用形状；Spring Page 在具体 service 中归一化。 */
interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

/** 401 后清除完整浏览器会话，避免后续请求继续携带失效 JWT。 */
function clearAuthStorage() {
  if (typeof window === "undefined") return;
  localStorage.removeItem("token");
  localStorage.removeItem("refreshToken");
  localStorage.removeItem("user");
}

export class ApiClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private getToken(): string | null {
    if (typeof window === "undefined") return null;
    return localStorage.getItem("token");
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    // headers 在唯一出口合并并移除 X-User-Id；即便调用方传入该头也不能跨越 JWT 信任边界。
    const token = this.getToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    // 禁止伪造 X-User-Id：身份只走 JWT
    if ("X-User-Id" in headers) {
      delete headers["X-User-Id"];
    }

    let response: Response;
    try {
      // 默认 30s 超时兜底；调用方自定义 signal 时叠加超时，两者任一触发即中止。
      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      response = await fetch(`${this.baseUrl}${path}`, {
        ...options,
        signal,
        headers,
      });
    } catch {
      // 统一网络错误文案（含超时/中断），但不返回假数据；页面根据业务语义选择离线占位或阻断写入。
      throw new Error("Network unavailable");
    }

    if (!response.ok) {
      const error = await response
        .json()
        .catch(() => ({ message: "Request failed" }));
      if (response.status === 401) clearAuthStorage();
      throw new Error(
        error.message ||
          (response.status === 401
            ? "Unauthorized"
            : `HTTP ${response.status}`),
      );
    }

    // 2xx 也必须符合业务信封；HTML 代理页或裸 JSON 不能被误当 data。
    const result: ApiResponse<T> = await response.json();
    if (!result || typeof result.code !== "number") {
      throw new Error("Invalid API response");
    }
    // Java/Go/Rust 后端均用 200 表示成功；同时保留对旧 code=0 契约的兼容。
    if (result.code !== 0 && result.code !== 200) {
      throw new Error(result.message || `Business error ${result.code}`);
    }
    return result.data;
  }

  /** JSON GET。 */
  async get<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "GET" });
  }

  /** JSON POST；undefined 不发送 body。 */
  async post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** JSON PUT。 */
  async put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "PUT",
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** JSON DELETE。 */
  async delete<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "DELETE" });
  }
}

export const api = new ApiClient(API_BASE);
export type { ApiResponse, PageResult };
