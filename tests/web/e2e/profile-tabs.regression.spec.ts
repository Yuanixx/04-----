// Regression: QA-003 - 个人页内容标签暴露内部实现状态
// Found by /qa on 2026-07-20
import { expect, test } from '@playwright/test';
import { mockApi } from './helpers';

test('赞过和收藏标签只展示面向用户的不可用状态', async ({ page }) => {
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

  for (const tabName of ['赞过', '收藏']) {
    await page.getByRole('tab', { name: tabName }).click();
    await expect(page.getByText(`暂时无法查看${tabName}的笔记`)).toBeVisible();
  }
  await expect(page.getByText(/接口尚未提供|mock 笔记/)).toHaveCount(0);
});
