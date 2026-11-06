import { expect, test } from '@playwright/test';
import { getAdminAppUrl } from '../../../frontend/apps/web/app/admin/admin-app-url';

test.describe('独立 Admin 入口', () => {
  test('只接受无凭据、无 fragment 的 HTTP(S) 地址', () => {
    expect(getAdminAppUrl(' ')).toBe('http://localhost:3001/');
    expect(getAdminAppUrl(' https://admin.example.com/ops ')).toBe(
      'https://admin.example.com/ops',
    );

    expect(() => getAdminAppUrl('ftp://admin.example.com')).toThrow(/HTTP/);
    expect(() => getAdminAppUrl('https://user:secret@admin.example.com')).toThrow(/凭据/);
    expect(() => getAdminAppUrl('https://admin.example.com/#users')).toThrow(/fragment/);
  });

  test('/admin 不跟随外站并重定向到唯一运营后台', async ({ request }) => {
    const response = await request.get('/admin', { maxRedirects: 0 });

    expect(response.status()).toBe(307);
    expect(response.headers().location).toBe(getAdminAppUrl());
  });
});
