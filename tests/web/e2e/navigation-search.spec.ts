import { expect, test } from '@playwright/test';

// 导航与搜索用例关注用户路径而非内部实现：全局导航应保持可达，查询参数应
// 驱动搜索状态，排序和详情返回链路应保留上下文。后端在需要时由 helper 模拟，
// 断言仍使用可见文本、role 和 URL，形成对无障碍标记与路由契约的双重约束。
import { failAllApiRequests, mockApi } from './helpers';

test.describe('导航与搜索', () => {
  // 导航、URL、缓存和竞态作为一个用户旅程验证；测试不读取组件 state，只观察地址与可见结果。
  test('全局导航可从发现页进入发布页', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/search');

    const publishLink = page.getByRole('link', { name: '发布', exact: true });
    await expect(publishLink).toBeVisible();
    await Promise.all([
      page.waitForURL(/\/publish$/, { timeout: 15_000 }),
      publishLink.click(),
    ]);
    await expect(page.getByRole('heading', { name: '发布笔记' })).toBeVisible();
  });

  test('首页侧栏的发现入口会导航到搜索页', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), '首页侧栏在移动视口隐藏');
    await failAllApiRequests(page);
    await page.goto('/');

    const discoverEntry = page
      .getByRole('link', { name: '发现', exact: true })
      .or(page.getByRole('button', { name: /^(发现|RED)$/ }));
    await discoverEntry.first().click();
    await expect(page).toHaveURL(/\/search$/);
    await expect(page.getByRole('searchbox', { name: '搜索笔记、用户、标签' })).toBeVisible();
  });

  test('首页笔记卡片可进入对应详情', async ({ page }) => {
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/feed/session')) {
        return { data: { sessionId: 'navigation-feed', expiresAt: Date.now() + 60_000, userId: 0 } };
      }
      if (url.pathname.endsWith('/feed')) {
        return {
          data: {
            items: [{
              noteId: 8801, score: 1, title: '真实首页卡片', coverUrl: null,
              authorName: '作者', authorAvatar: null, likeCount: 3, commentCount: 0, category: '推荐',
            }],
            nextCursor: null, hasMore: false, channelCounts: { hot: 1 }, timing: {},
          },
        };
      }
      if (url.pathname.endsWith('/notes/8801/likes')) return { data: { count: 3 } };
      if (url.pathname.endsWith('/notes/8801/comments')) return { data: [] };
      if (url.pathname.endsWith('/notes/8801')) {
        return {
          data: {
            id: 8801, userId: 9, title: '真实首页卡片', content: '正文', visibility: 'PUBLIC',
            status: 'APPROVED', categoryId: 1, locationLat: null, locationLng: null,
            createdAt: '2026-07-27T00:00:00Z', updatedAt: '2026-07-27T00:00:00Z', images: [], tags: [],
          },
        };
      }
      if (url.pathname.endsWith('/users/9/profile')) {
        return { data: { id: 9, nickname: '作者', avatarUrl: null, bio: '', role: 'USER' } };
      }
      return null;
    });
    await page.goto('/');

const firstCard = page.getByTestId('feed-card').first();
    await expect(firstCard).toBeVisible();
    await expect(firstCard).toHaveAttribute('href', /^\/note\/\d+/);
    const href = await firstCard.getAttribute('href');
    const cardTitle = (await firstCard.locator('h3').innerText()).trim();
    expect(href).toMatch(/^\/note\/\d+/);
    if (!href) throw new Error('首页笔记卡片缺少 href');
    const expectedUrl = new URL(href, page.url());
    await firstCard.click();
    await expect(page).toHaveURL(expectedUrl.toString());
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(cardTitle);
  });

  test('首页清除未提交的搜索草稿不会跳转到搜索页', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/');

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('还没提交的草稿');
    await page.getByRole('button', { name: '清除搜索', exact: true }).click();

    await expect(search).toHaveValue('');
    await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === '');
    await expect(page.getByTestId('discovery-shell')).toBeVisible();
  });

  test('搜索栏聚焦保持中性且只显示一个清除按钮', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/');

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    const initialBackground = await search.evaluate((element) => {
      const form = element.closest('form');
      if (!form) throw new Error('搜索框缺少外层表单');
      return getComputedStyle(form).backgroundColor;
    });
    await search.fill('聚焦检查');
    await search.focus();

    await expect(search).toHaveAttribute('type', 'text');
    await expect(page.getByRole('button', { name: '清除搜索', exact: true })).toHaveCount(1);
    await expect.poll(() => search.evaluate((element) => {
      const form = element.closest('form');
      if (!form) throw new Error('搜索框缺少外层表单');
      const styles = getComputedStyle(form);
      const probe = document.createElement('span');
      probe.style.color = 'var(--color-primary-200)';
      document.body.appendChild(probe);
      const primaryBorder = getComputedStyle(probe).color;
      probe.style.color = 'var(--color-primary-50)';
      const primaryRing = getComputedStyle(probe).color;
      probe.remove();
      return {
        background: styles.backgroundColor,
        usesPrimaryBorder: styles.borderColor === primaryBorder,
        usesPrimaryRing: styles.boxShadow.includes(primaryRing),
      };
    })).toEqual({
      background: initialBackground,
      usesPrimaryBorder: false,
      usesPrimaryRing: false,
    });
  });

  test('首页搜索使用客户端导航并保持发现页外壳', async ({ page }) => {
    let searchRequests = 0;
    const documentRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname.endsWith('/api/v1/search')) searchRequests += 1;
      if (request.resourceType() === 'document') documentRequests.push(request.url());
    });
    await failAllApiRequests(page);
    await page.goto('/');
    const shell = page.getByTestId('discovery-shell');
    await shell.evaluate((element) => { element.setAttribute('data-persistence-marker', 'original-shell'); });
    documentRequests.length = 0;

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('咖啡');
    await search.press('Enter');

    await expect(page).toHaveURL(/\/search\?q=/);
    await expect(page.getByText(/搜索“咖啡”，共/)).toBeVisible();
    await expect(page.locator('[aria-current="page"]:visible').filter({ hasText: '发现' })).toBeVisible();
    await expect(shell).toHaveAttribute('data-persistence-marker', 'original-shell');
    expect(documentRequests, '首页到搜索页不应发生整页 document 导航').toEqual([]);
    expect(searchRequests, '每个关键词只应请求一次搜索 API').toBe(1);

    const localResults = page.getByTestId('search-results-grid');
    await expect(localResults.locator('article').first()).toBeVisible();
    await expect(localResults.locator('a[href^="/note/"]')).toHaveCount(0);
  });

  test('搜索 URL 支持前进后退并在裸搜索页清空状态', async ({ page }) => {
    // 浏览器 history 是搜索状态源；回到裸 `/search` 后旧请求或缓存不能重新填充结果。
    await failAllApiRequests(page);
    await page.goto('/search');
    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });

    await search.fill('咖啡');
    await search.press('Enter');
    await expect(page.getByText(/搜索“咖啡”，共/)).toBeVisible();

    await search.fill('穿搭');
    await search.press('Enter');
    await expect(page.getByText(/搜索“穿搭”，共/)).toBeVisible();

    await page.goBack();
    await expect(search).toHaveValue('咖啡');
    await expect(page.getByText(/搜索“咖啡”，共/)).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/search$/);
    await expect(search).toHaveValue('');
    await expect(page.getByRole('heading', { name: '热门搜索' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '探索此刻' })).toBeVisible();
    await expect(page.getByTestId('search-discovery-grid')).toBeVisible();
  });

  test('排序写入 URL，详情返回时恢复结果且不闪加载骨架', async ({ page }) => {
    // 详情返回命中内存快照时不应重发搜索或短暂回到 skeleton。
    let searchRequests = 0;
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (!url.pathname.endsWith('/search')) return null;
      searchRequests += 1;
      return {
        data: {
          items: [
            { id: 8821, title: '低热度结果', authorName: '排序测试', likeCount: 3, createdAt: '2026-07-01T00:00:00Z', tags: ['排序'] },
            { id: 8822, title: '高热度结果', authorName: '排序测试', likeCount: 99, createdAt: '2026-06-01T00:00:00Z', tags: ['排序'] },
          ],
          page: 0,
          size: 20,
          total: 2,
          query: url.searchParams.get('q'),
        },
      };
    });
    await page.goto('/search?q=%E6%8E%92%E5%BA%8F');
    await expect(page.getByText('低热度结果')).toBeVisible();

    await page.getByRole('tab', { name: '热门' }).click();
    await expect(page).toHaveURL(/q=%E6%8E%92%E5%BA%8F&sort=popular/);
    await expect(page.getByRole('tab', { name: '热门' })).toHaveAttribute('aria-selected', 'true');
    const firstResult = page.locator('[data-testid="search-results-grid"] a').first();
    await expect(firstResult).toContainText('高热度结果');
    const href = await firstResult.getAttribute('href');
    expect(new URL(href || '', page.url()).searchParams.get('sort')).toBe('popular');

    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        if (document.querySelector('[aria-label="正在加载搜索结果"]')) {
          document.body.dataset.sawSearchSkeleton = 'true';
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    await firstResult.click();
    await expect(page).toHaveURL(/\/note\/8822/);
    await page.goBack();

    await expect(page.getByRole('tab', { name: '热门' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-testid="search-results-grid"] a').first()).toContainText('高热度结果');
    await expect(page.locator('body')).not.toHaveAttribute('data-saw-search-skeleton', 'true');
    expect(searchRequests).toBe(1);
  });

  test('API 中断时搜索降级到本地结果，并可清空', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/search');

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('咖啡');
    await search.press('Enter');

    await expect(page.getByText(/搜索“咖啡”，共/)).toBeVisible();
    const degradedResults = page.getByTestId('search-results-grid');
    await expect(degradedResults.locator('article').first()).toBeVisible();
    await expect(degradedResults.locator('a[href^="/note/"]')).toHaveCount(0);
    await page.getByRole('button', { name: '清除搜索' }).click();
    await expect(page.getByRole('heading', { name: '热门搜索' })).toBeVisible();
  });

  test('无匹配搜索显示明确空状态', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/search');

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('不存在的唯一关键词-92831');
    await search.press('Enter');

    await expect(page.getByText(/没有找到相关(?:内容|结果)/)).toBeVisible();
    await expect(page.getByText('试试其他关键词或热门标签')).toBeVisible();
    await expect(page.getByRole('heading', { name: '换个方向看看' })).toBeVisible();
    await expect(page.getByTestId('search-empty-recommendations')).toBeVisible();
  });

  test('后端搜索结果可正常映射并展示', async ({ page }) => {
    let requestedQuery = '';
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/search')) {
        requestedQuery = url.searchParams.get('q') ?? '';
        return {
          data: {
            items: [
              { id: 8801, title: 'API 特供咖啡地图', authorName: '测试作者', likeCount: 42, tags: ['咖啡'] },
              { title: '缺少 ID 的坏数据', authorName: '异常记录' },
            ],
            page: 0,
            size: 20,
            total: 37,
            query: requestedQuery,
          },
        };
      }
      return null;
    });
    await page.goto('/search');

    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });
    await search.fill('咖啡地图');
    await search.press('Enter');

    await expect(page.getByText('API 特供咖啡地图')).toBeVisible();
    await expect(page.getByText('测试作者')).toBeVisible();
    await expect(page.getByText(/共\s*37\s*个结果/)).toBeVisible();
    await expect(page.getByText('缺少 ID 的坏数据')).toHaveCount(0);
    expect(requestedQuery).toBe('咖啡地图');
  });

  test('离线降级后可用同一关键词重试后端', async ({ page }) => {
    // 相同 query 的显式重试必须分配新请求代次，不能被“已搜索”去重逻辑吞掉。
    let attempts = 0;
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (!url.pathname.endsWith('/search')) return null;
      attempts += 1;
      if (attempts === 1) return { status: 503, message: 'temporary outage' };
      return {
        data: {
          items: [{ id: 9901, title: '重试后恢复的结果', authorName: '恢复服务', likeCount: 1, tags: ['重试'] }],
          page: 0,
          size: 20,
          total: 1,
          query: url.searchParams.get('q'),
        },
      };
    });

    await page.goto('/search?q=%E9%87%8D%E8%AF%95%E8%AF%8D');
    await expect(page.getByRole('button', { name: '重试后端搜索' })).toBeVisible();
    await page.getByRole('button', { name: '重试后端搜索' }).click();

    await expect(page.getByText('重试后恢复的结果')).toBeVisible();
    await expect(page.getByRole('button', { name: '重试后端搜索' })).toHaveCount(0);
    expect(attempts).toBe(2);
  });

  test('较慢的旧请求不能覆盖较新的搜索结果', async ({ page }) => {
    // 人为延迟第一个关键词；第二个结果先完成后，旧响应必须因 requestId 不匹配被丢弃。
    await mockApi(page, async (request) => {
      const url = new URL(request.url());
      if (!url.pathname.endsWith('/search')) return null;
      const query = url.searchParams.get('q') || '';
      await new Promise((resolve) => setTimeout(resolve, query === '慢请求' ? 1_000 : 20));
      return {
        data: {
          items: [{ id: query === '慢请求' ? 9911 : 9912, title: `${query}的结果`, authorName: '竞态测试', likeCount: 0, tags: [query] }],
          page: 0,
          size: 20,
          total: 1,
          query,
        },
      };
    });
    await page.goto('/search');
    const search = page.getByRole('searchbox', { name: '搜索笔记、用户、标签' });

    const slowRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.get('q') === '慢请求');
    const slowNavigation = page.waitForURL(/q=%E6%85%A2%E8%AF%B7%E6%B1%82/, { timeout: 15_000 });
    await search.fill('慢请求');
    await search.press('Enter');
    await Promise.all([slowRequest, slowNavigation]);
    await expect(search).toHaveValue('慢请求');
    const fastRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.get('q') === '快请求');
    await search.fill('快请求');
    await search.press('Enter');
    await fastRequest;

    await expect(page.getByText('快请求的结果')).toBeVisible();
    await page.waitForTimeout(1_100);
    await expect(page.getByText('快请求的结果')).toBeVisible();
    await expect(page.getByText('慢请求的结果')).toHaveCount(0);
  });
});
