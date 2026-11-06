import { expect, test } from '@playwright/test';

// 服务契约测试直接调用前端 service，验证 URL、HTTP method、请求体和统一响应解包。
// 这组用例不依赖浏览器页面，因此能在 UI 回归前尽早发现接口签名漂移；每个测试
// 都通过 mock route 固定返回值，避免真实后端数据、时间和权限状态造成非确定性。
import { ApiClient } from '../../../frontend/apps/web/services/api';
import { authService } from '../../../frontend/apps/web/services/auth';
import { normalizeNotesPage, noteService, type Note } from '../../../frontend/apps/web/services/notes';

const originalFetch = globalThis.fetch;

test.describe.configure({ mode: 'serial' });

// 本文件替换 global fetch，必须串行执行并在每例后恢复，避免并行用例互相消费 mock。

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockJsonResponse(
  body: unknown,
  capture?: (url: string, init?: RequestInit) => void,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    capture?.(url, init);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

const note: Note = {
  id: 7,
  title: '契约测试',
  content: '内容',
  userId: 3,
  visibility: 'PUBLIC',
  status: 'APPROVED',
  categoryId: null,
  locationLat: null,
  locationLng: null,
  createdAt: '2026-07-17T00:00:00Z',
  updatedAt: '2026-07-17T00:00:00Z',
};

test('API client accepts Java success code 200 and normalizes a trailing base slash', async () => {
  let requestedUrl = '';
  mockJsonResponse(
    { code: 200, message: 'ok', data: { status: 'ok' }, timestamp: '2026-07-17T00:00:00Z' },
    (url) => { requestedUrl = url; },
  );

  const client = new ApiClient('http://backend.test/api/v1/');
  await expect(client.get<{ status: string }>('/health')).resolves.toEqual({ status: 'ok' });
  expect(requestedUrl).toBe('http://backend.test/api/v1/health');
});

test('API client keeps compatibility with legacy success code 0', async () => {
  mockJsonResponse({ code: 0, message: 'ok', data: ['compatible'], timestamp: 1780000000000 });

  const client = new ApiClient('http://backend.test/api/v1');
  await expect(client.get<string[]>('/compat')).resolves.toEqual(['compatible']);
});

test('profile update uses the Java route and query-parameter contract', async () => {
  // Java controller 从 query 读取资料字段；若误改成 JSON body，该断言会在 UI 测试前失败。
  let requestedUrl = '';
  let requestedInit: RequestInit | undefined;
  mockJsonResponse(
    {
      code: 200,
      message: 'ok',
      data: { id: 3, nickname: '新昵称', avatarUrl: null, bio: '', role: 'USER' },
      timestamp: '2026-07-17T00:00:00Z',
    },
    (url, init) => {
      requestedUrl = url;
      requestedInit = init;
    },
  );

  await authService.updateProfile({ nickname: '新昵称', bio: '' });

  const url = new URL(requestedUrl);
  expect(url.pathname).toBe('/api/v1/users/me');
  expect(url.searchParams.get('nickname')).toBe('新昵称');
  expect(url.searchParams.get('bio')).toBe('');
  expect(requestedInit?.method).toBe('PUT');
  expect(requestedInit?.body).toBeUndefined();
});

test('user notes normalize Java Spring Page into the Web page shape', async () => {
  // 重点防止 Spring `content/number/last` 被当成 cursor payload，导致个人页永远空列表。
  let requestedUrl = '';
  mockJsonResponse(
    {
      code: 200,
      message: 'ok',
      data: {
        content: [note],
        number: 0,
        size: 20,
        totalElements: 21,
        last: false,
      },
      timestamp: '2026-07-17T00:00:00Z',
    },
    (url) => { requestedUrl = url; },
  );

  await expect(noteService.getUserNotes(3, 0, 20)).resolves.toEqual({
    items: [note],
    nextCursor: '1',
    hasMore: true,
    pageSize: 20,
  });
  expect(new URL(requestedUrl).searchParams.get('userId')).toBe('3');
});

test('user notes normalization remains compatible with Go/Rust cursor pages', () => {
  expect(normalizeNotesPage({
    items: [note],
    cursor: 'next-page',
    hasMore: true,
    pageSize: 10,
  })).toEqual({
    items: [note],
    nextCursor: 'next-page',
    hasMore: true,
    pageSize: 10,
  });
});
