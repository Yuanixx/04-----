// Regression: QA-005 - 他人资料页错误高亮“我的”导航
// Found by /qa on 2026-07-20
import { expect, test } from '@playwright/test';
import { mockApi } from './helpers';

test('只有当前登录用户自己的资料页才高亮“我的”', async ({ page }) => {
  await mockApi(page, (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith('/users/13/profile')) {
      return { data: { id: 13, nickname: '资料用户', noteCount: 0 } };
    }
    if (pathname.endsWith('/notes')) {
      return { data: { items: [], nextCursor: null, hasMore: false, pageSize: 20 } };
    }
    return null;
  });

  await page.goto('/profile/13');
  await expect(page.locator('a[aria-current="page"]').filter({ hasText: '我的' })).toHaveCount(0);

  await page.evaluate(() => {
    localStorage.setItem('token', 'owner-token');
    localStorage.setItem('user', JSON.stringify({ id: 13, nickname: '资料用户', role: 'USER' }));
    window.dispatchEvent(new Event('moment:auth-changed'));
  });
  await expect(page.locator('a[href="/profile/13"][aria-current="page"]')).toHaveCount(2);
});
