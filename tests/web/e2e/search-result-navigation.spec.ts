import { expect, test } from '@playwright/test';

import { failAllApiRequests, mockApi } from './helpers';

test.describe('搜索结果详情边界', () => {
  test('发现与离线降级的本地结果不生成无效详情链接', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/search');

    const discoveryGrid = page.getByTestId('search-discovery-grid');
    await expect(discoveryGrid.locator('.discovery-card').first()).toBeVisible();
    await expect(discoveryGrid.locator('a[href^="/note/"]')).toHaveCount(0);

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('咖啡');
    await search.press('Enter');

    const degradedGrid = page.getByTestId('search-results-grid');
    await expect(page.getByRole('button', { name: '重试后端搜索' })).toBeVisible();
    await expect(degradedGrid.locator('.discovery-card').first()).toBeVisible();
    await expect(degradedGrid.locator('a[href^="/note/"]')).toHaveCount(0);
  });

  test('API 返回的真实结果仍可进入对应详情', async ({ page }) => {
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/search')) {
        return {
          data: {
            items: [{ id: 8801, title: 'API 可跳转结果', authorName: '真实作者', likeCount: 8, tags: ['咖啡'] }],
            page: 0,
            size: 20,
            total: 1,
            query: url.searchParams.get('q'),
          },
        };
      }
      if (url.pathname.endsWith('/notes/8801/likes')) return { data: { count: 8 } };
      if (url.pathname.endsWith('/notes/8801/comments')) return { data: [] };
      if (url.pathname.endsWith('/notes/8801')) {
        return {
          data: {
            id: 8801,
            userId: 55,
            title: 'API 可跳转结果',
            content: '来自真实搜索结果的详情',
            visibility: 'PUBLIC',
            status: 'APPROVED',
            categoryId: 2,
            locationLat: null,
            locationLng: null,
            createdAt: '2026-07-20T00:00:00Z',
            updatedAt: '2026-07-20T00:00:00Z',
            images: [],
            tags: ['咖啡'],
          },
        };
      }
      if (url.pathname.endsWith('/users/55/profile')) {
        return { data: { id: 55, nickname: '真实作者', avatarUrl: null, bio: '', role: 'USER' } };
      }
      return null;
    });

    await page.goto('/search?q=%E5%92%96%E5%95%A1');
    const resultLink = page.getByRole('link', { name: '查看笔记：API 可跳转结果' });
    await expect(resultLink).toHaveAttribute('href', '/note/8801?from=search&q=%E5%92%96%E5%95%A1');

    await resultLink.click();
    await expect(page).toHaveURL(/\/note\/8801\?from=search&q=%E5%92%96%E5%95%A1$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('API 可跳转结果');
  });
});
