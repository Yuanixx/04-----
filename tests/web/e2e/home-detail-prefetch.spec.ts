import { expect, test, type Page } from '@playwright/test';

import { failAllApiRequests } from './helpers';

const IMAGE_FIXTURE = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  'base64',
);

async function mockPicsumImages(page: Page) {
  await page.route('https://picsum.photos/**', (route) => route.fulfill({
    status: 200,
    contentType: 'image/gif',
    body: IMAGE_FIXTURE,
  }));
}

function isNotePrefetch(url: string): boolean {
  const requestUrl = new URL(url);
  return /^\/note\/\d+$/.test(requestUrl.pathname) && requestUrl.searchParams.has('_rsc');
}

test.describe('首页详情链接预取', () => {
  test.beforeEach(async ({ page }) => {
    await mockPicsumImages(page);
    await failAllApiRequests(page);
  });

  test('推荐流和轮播切换不会提前请求详情 RSC', async ({ page }) => {
    const detailPrefetches: string[] = [];
    page.on('request', (request) => {
      if (isNotePrefetch(request.url())) detailPrefetches.push(request.url());
    });

    await page.goto('/');
    await expect(page.getByTestId('feed-card').first()).toBeVisible();
    await page.getByRole('button', { name: '暂停自动播放' }).click();
    await page.getByRole('button', { name: '下一条精选推荐' }).click();
    await page.getByRole('button', { name: '美食', exact: true }).click();
    await page.waitForTimeout(1_000);

    expect(detailPrefetches).toEqual([]);
  });

  test('离线瀑布流和精选预览不生成持久资源详情链接', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: '暂停自动播放' }).click();

    await expect(page.getByTestId('feed-card').first()).not.toHaveAttribute('href');
    await expect(page.getByTestId('featured-carousel').locator('a[href^="/note/"]')).toHaveCount(0);
  });
});
