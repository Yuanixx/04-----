/**
 * @file api.ts
 * @brief 管理台 API 客户端：fetch 封装、令牌注入与错误信封解包。
 * @description 所有请求携带管理员令牌；401 统一清理会话并跳转登录，业务错误透出 message 供页面提示。端点路径与后端 /admin 契约一一对应。
 */
/**
 * 运营后台的传输层。
 *
 * `ApiClient` 是唯一允许触碰 fetch 和 localStorage 的边界：上层组件只接收解包后
 * 的数据或 `ApiError`。此处兼容 Java 新旧成功码（200/0），但对缺少 code/data
 * 的 2xx 响应仍然拒绝，防止把 HTML 错误页当成有效业务数据。
 */
/** 表示后端接收或返回的任意 JSON 对象。 */
export type JsonObject = Record<string, unknown>;

/** 后端统一成功响应的外层结构。 */
export interface ApiEnvelope<T> {
  code: number;
  message: string;
  data: T;
  timestamp: string | number;
}

/** 后端错误响应中可供前端展示和定位的信息。 */
export interface ErrorEnvelope {
  code?: string | number;
  message?: string;
  details?: Record<string, string>;
  timestamp?: string | number;
}

/** 登录用户的公开资料及权限角色。 */
export interface AuthProfile {
  id: number;
  nickname: string;
  avatarUrl: string | null;
  bio: string | null;
  role: string;
}

/** 登录成功后需要持久化的令牌与用户资料。 */
export interface AuthResponse {
  userId: number;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  profile: AuthProfile;
}

/** 运营看板展示的核心业务指标。 */
export interface DashboardMetrics {
  dau: number;
  mau: number;
  exposure: number;
  ctr: number;
  newUsers: number;
  newNotes: number;
  timestamp: number;
  /** 近 24 小时真实曝光行数（来自 feed_exposure 事实表）。 */
  exposure24h?: number;
  /** 近 24 小时点击行数（来自 behavior_event）。 */
  click24h?: number;
  /** 近 24 小时点击率（0-1 小数，展示时乘 100）。 */
  ctr24h?: number;
  /** 近 24 小时曝光覆盖的去重用户数。 */
  exposedUsers24h?: number;
  /** 近 24 小时各实验桶曝光量，用于确认分桶是否均衡。 */
  experiments?: Array<{ experiment: string; bucket: string; exposures: number }>;
  /** AI 审核判定为高风险且仍在待审队列的任务数。 */
  highRiskPending?: number;
}

/** 内容审核队列的汇总统计。 */
export interface AuditQueueStats {
  pending: number;
  reviewedToday: number;
  realtimePending: number | null;
}

/** 搜索事件 outbox 的积压统计：三态计数 + 最近失败明细。 */
export interface OutboxStats {
  pending: number;
  published: number;
  failed: number;
  recentFailures: Array<Record<string, unknown>>;
}

/** 与后端分页接口一致的通用结果结构。 */
export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
}

/** 等待或已经完成处理的内容审核任务。 */
export interface AuditTask {
  id: number;
  target_type: string;
  target_id: number;
  status: string;
  risk_score: number | null;
  ai_result: unknown;
  queue_level: string | null;
  reviewer_id: number | null;
  review_comment: string | null;
  reviewed_at: string | null;
  created_at: string;
}

/** 运营后台用户列表中的管理视图。 */
export interface ManagedUser {
  id: number;
  nickname: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  noteCount: number;
  followerCount: number;
}

/** 推荐配置的一条历史版本记录。 */
export interface ConfigHistoryEntry {
  id?: number;
  config_key?: string;
  config?: JsonObject | string;
  version: number;
  operator?: number | null;
  comment?: string | null;
  created_at?: string;
}

/** A/B 实验列表记录，保留后端扩展字段。 */
export interface ExperimentRecord extends JsonObject {
  id: string;
  /** 被 canary 守卫自动回滚的时间戳；存在即表示流量已被收回对照组。 */
  rollback_at?: string;
  /** 回滚原因（决策引擎写入的判定摘要），用于运营追溯为什么被收回。 */
  rollback_reason?: string;
}

export const AUTH_EXPIRED_EVENT = "admin-auth-expired";
export const API_BASE = resolveApiBase(import.meta.env.VITE_API_URL);

const ACCESS_TOKEN_KEY = "token";
const REFRESH_TOKEN_KEY = "refreshToken";
const USER_KEY = "user";

/** 保留 HTTP 状态、业务错误码及校验详情的请求异常。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, string>;

  constructor(
    message: string,
    status: number,
    code: string,
    details?: Record<string, string>,
  ) {
    // 保留可序列化的后端字段，UI 可以区分 401、409 和字段校验错误，而不用解析 message。
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 规范化可配置的 API 根路径并移除末尾斜杠。 */
export function resolveApiBase(configured?: string): string {
  const base = configured?.trim() || "/api/v1";
  return base.replace(/\/+$/, "");
}

/** 安全获取浏览器存储，兼容 SSR 与禁用存储的环境。 */
function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 读取并最小校验本地保存的用户资料。 */
export function readStoredProfile(): AuthProfile | null {
  const raw = storage()?.getItem(USER_KEY);
  if (!raw) return null;
  try {
    const profile = JSON.parse(raw) as Partial<AuthProfile>;
    if (typeof profile.id !== "number" || typeof profile.role !== "string")
      return null;
    return profile as AuthProfile;
  } catch {
    return null;
  }
}

/** 判断本地是否同时具有访问令牌与管理员身份。 */
export function hasAdminSession(): boolean {
  return Boolean(
    storage()?.getItem(ACCESS_TOKEN_KEY) &&
    readStoredProfile()?.role === "ADMIN",
  );
}

/** 将登录结果写入浏览器会话存储。 */
export function saveSession(auth: AuthResponse): void {
  const target = storage();
  if (!target) return;
  target.setItem(ACCESS_TOKEN_KEY, auth.accessToken);
  target.setItem(REFRESH_TOKEN_KEY, auth.refreshToken);
  target.setItem(USER_KEY, JSON.stringify(auth.profile));
}

/** 清除全部本地鉴权凭证与用户资料。 */
export function clearSession(): void {
  const target = storage();
  target?.removeItem(ACCESS_TOKEN_KEY);
  target?.removeItem(REFRESH_TOKEN_KEY);
  target?.removeItem(USER_KEY);
}

/** 将未知值收窄为非数组对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从未知响应体中提取规范化错误字段。 */
function errorEnvelope(value: unknown): ErrorEnvelope {
  if (!isRecord(value)) return {};
  return {
    code:
      typeof value.code === "string" || typeof value.code === "number"
        ? value.code
        : undefined,
    message: typeof value.message === "string" ? value.message : undefined,
    details: isRecord(value.details)
      ? Object.fromEntries(
          Object.entries(value.details).map(([key, item]) => [
            key,
            String(item),
          ]),
        )
      : undefined,
  };
}

/** 通知应用层当前会话已经失效。 */
function dispatchAuthExpired(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  }
}

/** 负责鉴权注入、统一响应解包与错误转换的 API 客户端。 */
export class ApiClient {
  private readonly baseUrl: string;

  constructor(baseUrl = API_BASE) {
    this.baseUrl = resolveApiBase(baseUrl);
  }

  /** 执行请求并严格校验 Java 后端的统一响应契约。 */
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    // Header 在这里集中构造，保证所有管理请求都带相同的 Accept/JWT 规则；删除客户端
    // 传入的 X-User-Id 是有意的信任边界，用户身份只能来自服务端验证的 token。
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body !== undefined)
      headers.set("Content-Type", "application/json");
    const token = storage()?.getItem(ACCESS_TOKEN_KEY);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    headers.delete("X-User-Id");

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    } catch {
      throw new ApiError("无法连接后端服务", 0, "NETWORK_ERROR");
    }

    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new ApiError(
          "后端返回了无法解析的响应",
          response.status,
          "INVALID_RESPONSE",
        );
      }
    }

    if (!response.ok) {
      const error = errorEnvelope(payload);
      if (response.status === 401) {
        clearSession();
        dispatchAuthExpired();
      }
      throw new ApiError(
        error.message || `请求失败（HTTP ${response.status}）`,
        response.status,
        String(error.code || `HTTP_${response.status}`),
        error.details,
      );
    }

    if (
      !isRecord(payload) ||
      typeof payload.code !== "number" ||
      !("data" in payload)
    ) {
      throw new ApiError(
        "后端响应不符合 ApiResponse 契约",
        response.status,
        "INVALID_RESPONSE",
      );
    }
    if (payload.code !== 200 && payload.code !== 0) {
      throw new ApiError(
        typeof payload.message === "string"
          ? payload.message
          : `业务错误 ${payload.code}`,
        response.status,
        String(payload.code),
      );
    }
    return payload.data as T;
  }

  /** 只读请求；GET 不附带 JSON body，避免触发不必要的预检。 */
  get<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "GET" });
  }

  /** 创建或动作型请求；调用方传 undefined 时保持空 body。 */
  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, {
      method: "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** 全量替换型更新；推荐配置必须把未知字段原样带回。 */
  put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, { method: "PUT", body: JSON.stringify(body) });
  }
}

/** 将已定义且非空的参数编码为查询字符串。 */
function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== "") search.set(key, String(value));
  });
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

const client = new ApiClient();

/** 运营后台所需的领域 API 集合；方法名与页面动作一一对应。 */
export const adminApi = {
  async login(email: string, password: string): Promise<AuthResponse> {
    const auth = await client.post<AuthResponse>("/auth/login", {
      email: email.trim(),
      password,
      deviceId: "admin-web",
    });
    if (auth.profile.role !== "ADMIN") {
      throw new ApiError("该账号没有运营后台权限", 403, "FORBIDDEN");
    }
    return auth;
  },

  logout(): Promise<void> {
    return client.post<void>("/auth/logout");
  },

  getDashboard(): Promise<DashboardMetrics> {
    return client.get<DashboardMetrics>("/admin/dashboard/overview");
  },

  getAuditStats(): Promise<AuditQueueStats> {
    return client.get<AuditQueueStats>("/admin/audit/queue/stats");
  },

  /** 搜索事件 outbox 的积压统计（只读）。 */
  getOutboxStats(): Promise<OutboxStats> {
    return client.get<OutboxStats>("/admin/outbox/stats");
  },

  /** 批量重投最早的失败事件，返回实际重置的事件数。 */
  retryFailedOutbox(limit = 100): Promise<number> {
    return client.post<number>(`/admin/outbox/retry-failed?limit=${limit}`, {});
  },

  getConfig(): Promise<JsonObject> {
    return client.get<JsonObject>("/admin/config");
  },

  updateConfig(config: JsonObject): Promise<void> {
    return client.put<void>("/admin/config", config);
  },

  rollbackConfig(version: number): Promise<void> {
    return client.post<void>(`/admin/config/rollback/${version}`);
  },

  getConfigHistory(
    page = 0,
    size = 20,
  ): Promise<PageResult<ConfigHistoryEntry>> {
    return client.get<PageResult<ConfigHistoryEntry>>(
      `/admin/config/history${query({ page, size })}`,
    );
  },

  async getConfigVersion(): Promise<number> {
    const payload = await client.get<unknown>("/admin/config/version");
    if (typeof payload === "number") return payload;
    if (isRecord(payload) && typeof payload.version === "number")
      return payload.version;
    throw new ApiError("配置版本响应不符合契约", 200, "INVALID_RESPONSE");
  },

  getAuditTasks(
    page: number,
    size: number,
    status?: string,
  ): Promise<PageResult<AuditTask>> {
    return client.get<PageResult<AuditTask>>(
      `/admin/audit/tasks${query({ page, size, status: status === "all" ? undefined : status })}`,
    );
  },

  reviewAuditTask(
    id: number,
    decision: "approve" | "reject",
    comment: string,
  ): Promise<void> {
    return client.post<void>(`/admin/audit/tasks/${id}/review`, {
      decision,
      comment,
    });
  },

  getUsers(
    page: number,
    size: number,
    status?: string,
  ): Promise<PageResult<ManagedUser>> {
    return client.get<PageResult<ManagedUser>>(
      `/admin/users${query({ page, size, status: status === "all" ? undefined : status })}`,
    );
  },

  updateUserStatus(id: number, status: "ACTIVE" | "BANNED"): Promise<void> {
    return client.post<void>(`/admin/users/${id}/status`, { status });
  },

  listExperiments(): Promise<ExperimentRecord[]> {
    return client.get<ExperimentRecord[]>("/admin/ab/experiments");
  },

  createExperiment(config: JsonObject): Promise<string> {
    return client.post<string>("/admin/ab/experiment", config);
  },
};

/** 将未知异常转换为可直接展示的错误文案。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败";
}

/** 判断失败是否由后端接口尚未提供导致。 */
export function isMissingEndpoint(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}
