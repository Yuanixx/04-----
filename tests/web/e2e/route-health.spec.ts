import { expect, test, type Page } from '@playwright/test';

// 路由健康用例覆盖公开页面在真实 API 与完全离线两种状态下的基本可用性。
// 访问页面后统一检查标题、body、横向溢出和运行时错误，这样布局或 hydration
// 回归会以稳定的基础契约暴露，而不是被单个文案断言掩盖。
import {
  expectHealthyDocument,
  failAllApiRequests,
  trackRuntimeErrors,
} from './helpers';

const routes = [
  { name: '首页', path: '/' },
  { name: '搜索', path: '/search' },
  { name: '登录', path: '/login' },
  { name: '发布', path: '/publish' },
  { name: '通知', path: '/notifications' },
  { name: '笔记详情', path: '/note/1' },
  { name: '个人页', path: '/profile/1' },
] as const;

async function expectRouteLandmark(page: Page, routeName: (typeof routes)[number]['name']) {
  switch (routeName) {
    case '首页':
      await expect(page.getByTestId('feed-card').first()).toBeVisible();
      await expect(page.locator('a[href^="/note/"]')).toHaveCount(0);
      break;
    case '搜索':
      await expect(page.getByRole('searchbox', { name: '搜索笔记、用户、标签' })).toBeVisible();
      break;
    case '登录':
      await expect(page.getByPlaceholder('请输入邮箱')).toBeVisible();
      break;
    case '发布':
      await expect(page.getByRole('heading', { name: '发布笔记' })).toBeVisible();
      break;
    case '通知':
      await expect(page.getByRole('heading', { name: '登录后查看通知' })).toBeVisible();
      break;
    case '笔记详情':
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: '点赞' })).toBeVisible();
      break;
    case '个人页':
      await expect(page.getByText(/用户资料暂时无法加载/)).toBeVisible();
      await expect(page.getByRole('button', { name: '重新加载' })).toBeVisible();
      break;
  }
}

test.describe('关键路由在 API 不可用时仍可用', () => {
  // 每条 route 都在 failAllApiRequests 下打开；若页面把网络错误升级为 hydration 崩溃、
  // 空 body 或固定宽度溢出，统一健康断言会直接失败。
  for (const route of routes) {
    test(`${route.name}：可见、无横向溢出、无运行时错误`, async ({ page }) => {
      await failAllApiRequests(page);
      const runtimeErrors = trackRuntimeErrors(page);

      const response = await page.goto(route.path);
      expect(response?.status()).toBeLessThan(400);
      await expectRouteLandmark(page, route.name);
      await page.waitForTimeout(500);
      await expectHealthyDocument(page, runtimeErrors);
    });
  }
});
