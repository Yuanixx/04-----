/**
 * 运营后台 API client 的契约测试。
 *
 * 测试故意停留在 fetch/Storage 边界，不挂载 React：这样可以精确验证 Java 统一
 * 响应信封、JWT 注入、401 清理和管理端写接口的 URL/body，而不被 UI 状态掩盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClient,
  ApiError,
  adminApi,
  hasAdminSession,
  readStoredProfile,
  resolveApiBase,
  saveSession,
  type AuthResponse,
} from '../../frontend/apps/admin/src/api';

/** 在测试环境中模拟浏览器 localStorage，隔离各用例的会话状态。 */
class MemoryStorage implements Storage {
  private values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

/** 构造带 JSON 内容类型的原始 HTTP 响应。 */
function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 按后端统一响应契约封装成功数据。 */
function success<T>(data: T, code = 200): Response {
  return response({ code, message: 'ok', data, timestamp: '2026-07-17T00:00:00Z' });
}

/** 可复用于会话与鉴权用例的管理员登录结果。 */
const adminAuth: AuthResponse = {
  userId: 7,
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  expiresIn: 900,
  profile: {
    id: 7,
    nickname: '管理员',
    avatarUrl: null,
    bio: null,
    role: 'ADMIN',
  },
};

describe('ApiClient Java contract', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // 每个用例都从空会话开始，避免上一个 401 或 saveSession 改变后续断言。
    vi.stubGlobal('localStorage', new MemoryStorage());
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    // 恢复全局 fetch/localStorage，防止 Vitest 文件之间共享浏览器伪实现。
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes the configurable API base', () => {
    // 配置值可能来自环境变量并带空格/多余斜杠；请求拼接必须只有一个分隔符。
    expect(resolveApiBase()).toBe('/api/v1');
    expect(resolveApiBase(' http://localhost:8081/api/v1/// ')).toBe('http://localhost:8081/api/v1');
  });

  it('injects the bearer token and unwraps code=200 data', async () => {
    // 同时检查安全边界：客户端只信 Authorization，不向后端伪造 X-User-Id。
    localStorage.setItem('token', 'admin-token');
    fetchMock.mockResolvedValueOnce(success({ dau: 12 }));
    const client = new ApiClient('/api/v1/');

    await expect(client.get<{ dau: number }>('/admin/dashboard/overview')).resolves.toEqual({ dau: 12 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/admin/dashboard/overview');
    expect(init.method).toBe('GET');
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer admin-token');
    expect((init.headers as Headers).has('X-User-Id')).toBe(false);
  });

  it('keeps compatibility with the legacy code=0 success envelope', async () => {
    fetchMock.mockResolvedValueOnce(success(['one'], 0));
    const client = new ApiClient('/api/v1');
    await expect(client.get<string[]>('/admin/ab/experiments')).resolves.toEqual(['one']);
  });

  it('rejects malformed successful responses instead of treating them as data', async () => {
    fetchMock.mockResolvedValueOnce(response({ value: 1 }));
    const client = new ApiClient('/api/v1');
    await expect(client.get('/admin/config')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      status: 200,
    });
  });

  it('preserves the Java error code, status, message, and validation details', async () => {
    fetchMock.mockResolvedValueOnce(response({
      code: 'CONFLICT',
      message: 'Audit task has already been reviewed',
      details: { task: 'claimed' },
      timestamp: '2026-07-17T00:00:00Z',
    }, 409));
    const client = new ApiClient('/api/v1');

    const error = await client.post('/admin/audit/tasks/1/review', {}).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: 'CONFLICT',
      status: 409,
      message: 'Audit task has already been reviewed',
      details: { task: 'claimed' },
    });
  });

  it('clears all locally stored credentials after a 401', async () => {
    // 401 必须清 access、refresh 和 profile 三项，避免页面继续显示过期管理员。
    saveSession(adminAuth);
    expect(hasAdminSession()).toBe(true);
    fetchMock.mockResolvedValueOnce(response({ code: 'UNAUTHORIZED', message: 'Authentication required' }, 401));
    const client = new ApiClient('/api/v1');

    await expect(client.get('/admin/users')).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(localStorage.getItem('token')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(readStoredProfile()).toBeNull();
  });

  it('uses the login contract and refuses a non-admin profile', async () => {
    fetchMock.mockResolvedValueOnce(success({
      ...adminAuth,
      profile: { ...adminAuth.profile, role: 'USER' },
    }));

    await expect(adminApi.login(' member@example.com ', 'secret')).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/login');
    expect(JSON.parse(String(init.body))).toEqual({
      email: 'member@example.com',
      password: 'secret',
      deviceId: 'admin-web',
    });
  });

  it('serializes audit pagination and review decisions exactly as AdminController expects', async () => {
    fetchMock
      .mockResolvedValueOnce(success({ items: [], total: 0, page: 2, size: 50 }))
      .mockResolvedValueOnce(success(null));

    await adminApi.getAuditTasks(2, 50, 'PENDING');
    await adminApi.reviewAuditTask(91, 'reject', '违规内容');

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/admin/audit/tasks?page=2&size=50&status=PENDING');
    const reviewInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/admin/audit/tasks/91/review');
    expect(JSON.parse(String(reviewInit.body))).toEqual({ decision: 'reject', comment: '违规内容' });
  });

  it('sends full config, rollback, and user status mutations to the real endpoints', async () => {
    fetchMock
      .mockResolvedValueOnce(success(null))
      .mockResolvedValueOnce(success(null))
      .mockResolvedValueOnce(success(null));

    await adminApi.updateConfig({ recall: { hotWeight: 0.4 }, custom: { keep: true } });
    await adminApi.rollbackConfig(12);
    await adminApi.updateUserStatus(42, 'BANNED');

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/admin/config');
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      recall: { hotWeight: 0.4 },
      custom: { keep: true },
    });
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/admin/config/rollback/12');
    expect(fetchMock.mock.calls[2][0]).toBe('/api/v1/admin/users/42/status');
    expect(JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body))).toEqual({ status: 'BANNED' });
  });

  it('keeps the camelCase user-list DTO returned by UserManageResponse', async () => {
    const user = {
      id: 42,
      nickname: '用户',
      email: 'user@example.com',
      role: 'USER',
      status: 'ACTIVE',
      createdAt: '2026-07-26T00:00:00Z',
      noteCount: 3,
      followerCount: 5,
    };
    fetchMock.mockResolvedValueOnce(success({ items: [user], total: 1, page: 0, size: 20 }));

    await expect(adminApi.getUsers(0, 20, 'ACTIVE')).resolves.toEqual({
      items: [user], total: 1, page: 0, size: 20,
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/admin/users?page=0&size=20&status=ACTIVE');
  });

  it('reads the current config version and paged audit history contracts', async () => {
    fetchMock
      .mockResolvedValueOnce(success({ version: 13 }))
      .mockResolvedValueOnce(success({
        items: [{ version: 13, config_key: 'rec:config', config: { recall: {} } }],
        total: 1,
        page: 0,
        size: 20,
      }));

    await expect(adminApi.getConfigVersion()).resolves.toBe(13);
    await expect(adminApi.getConfigHistory(0, 20)).resolves.toEqual({
      items: [{ version: 13, config_key: 'rec:config', config: { recall: {} } }],
      total: 1,
      page: 0,
      size: 20,
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/admin/config/version');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/admin/config/history?page=0&size=20');
  });
});
