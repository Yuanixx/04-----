import { expect, test, type Page } from '@playwright/test';

// 内容用例覆盖离线详情、个人资料编辑与路由竞态。
// 测试只注入最小 API 响应，并检查状态标签、表单控件和跳转结果；这保证页面
// 在数据缺失时仍给出可理解反馈，同时不会把实现细节（例如组件层级）写死。
import { failAllApiRequests, mockApi } from './helpers';

async function navigateViaProfileLink(page: Page, userId: number): Promise<void> {
  // 临时切换本地用户仅为让壳层生成目标 Next Link，从而测试真实客户端导航；
  // finally 恢复原快照，不能让测试辅助身份泄漏到后续关注/编辑断言。
  const originalUser = await page.evaluate(() => localStorage.getItem('user'));
  await page.evaluate((id) => {
    const stored = JSON.parse(localStorage.getItem('user') || '{}') as Record<string, unknown>;
    localStorage.setItem('user', JSON.stringify({ ...stored, id }));
    window.dispatchEvent(new Event('moment:auth-changed'));
  }, userId);
  const profileLink = page.locator(`a[href="/profile/${userId}"]:visible`).first();
  await expect(profileLink).toBeVisible();
  try {
    await profileLink.click();
    await expect(page).toHaveURL(new RegExp(`/profile/${userId}$`));
  } finally {
    await page.evaluate((stored) => {
      if (stored === null) localStorage.removeItem('user');
      else localStorage.setItem('user', stored);
      window.dispatchEvent(new Event('moment:auth-changed'));
    }, originalUser);
  }
}

test.describe('笔记详情与个人页', () => {
  // 覆盖“读取可局部失败、写入必须真实确认、路由切换使旧响应失效”的内容边界。
  test('笔记接口中断时展示与路由一致的明确离线占位', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/note/999');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('笔记 #999');
    await expect(page.getByRole('alert').filter({ hasText: '不会用其他笔记冒充' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /评论/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: '相关推荐' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '相关推荐' }).locator('..').locator('a[href^="/note/"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '点赞' })).toBeDisabled();
    await expect(page.getByRole('button', { name: '+ 关注', exact: true }).first()).toBeDisabled();

    await expect(page.getByRole('button', { name: '下一张' })).toHaveCount(0);
  });

  test('真实详情使用持久化图片标签并把互动提交到后端', async ({ page }) => {
    const calls: string[] = [];
    await page.addInitScript(() => {
      localStorage.setItem('token', 'reader-token');
      localStorage.setItem('user', JSON.stringify({ id: 9, nickname: '读者', avatarUrl: null, bio: '', role: 'USER' }));
    });
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      calls.push(`${request.method()} ${url.pathname}`);
      if (url.pathname.endsWith('/notes/777/likes')) return { data: { count: 7 } };
      if (url.pathname.endsWith('/notes/777/comments')) return { data: [] };
      if (url.pathname.endsWith('/notes/777')) {
        return {
          data: {
            id: 777,
            userId: 55,
            title: '数据库详情契约',
            content: '来自 PostgreSQL 的正文',
            visibility: 'PUBLIC',
            status: 'APPROVED',
            categoryId: 2,
            locationLat: null,
            locationLng: null,
            createdAt: '2026-07-17T00:00:00Z',
            updatedAt: '2026-07-17T00:00:00Z',
            images: [{ id: 1, url: 'https://picsum.photos/seed/detail-contract/800/600', width: 800, height: 600, sortOrder: 0 }],
            tags: ['真实标签', '契约测试'],
          },
        };
      }
      if (url.pathname.endsWith('/users/55/profile')) {
        return { data: { id: 55, nickname: '真实作者', avatarUrl: null, bio: '数据库作者资料', role: 'USER' } };
      }
      if (url.pathname.endsWith('/like') && request.method() === 'POST') {
        return { data: { liked: true, count: 8 } };
      }
      if (url.pathname.endsWith('/follow') && request.method() === 'POST') {
        return { data: null };
      }
      return null;
    });

    await page.goto('/note/777');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('数据库详情契约');
    await expect(page.getByText('来自 PostgreSQL 的正文')).toBeVisible();
    await expect(page.getByText('真实作者', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('#真实标签')).toBeVisible();
    await expect(page.getByRole('img', { name: '数据库详情契约' })).toBeVisible();

    await page.getByRole('button', { name: '点赞' }).click();
    await expect(page.getByRole('button', { name: '取消点赞' })).toContainText('8');
    await page.getByRole('button', { name: '+ 关注', exact: true }).first().click();
    await expect(page.getByRole('button', { name: '已关注', exact: true }).first()).toBeVisible();
    expect(calls).toContain('POST /api/v1/like');
    expect(calls).toContain('POST /api/v1/follow');
  });

  test('个人页接口中断时显示明确错误且不使用 mock 资料或假关注状态', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/profile/1');

    await expect(page.getByText(/用户资料暂时无法加载/)).toBeVisible();
    await expect(page.getByRole('button', { name: '重新加载' })).toBeVisible();
    await expect(page.locator('a[href^="/note/"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '关注', exact: true })).toHaveCount(0);
  });

  test('个人页展示真实统计和笔记，并把关注 toggle 提交到后端', async ({ page }) => {
    const calls: string[] = [];
    let followAttempts = 0;
    await page.addInitScript(() => {
      localStorage.setItem('token', 'profile-reader-token');
      localStorage.setItem('user', JSON.stringify({ id: 9, nickname: '读者', role: 'USER' }));
    });
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      calls.push(`${request.method()} ${url.pathname}`);
      if (url.pathname.endsWith('/users/42/profile')) {
        return {
          data: {
            id: 42,
            nickname: '真实主页用户',
            avatarUrl: null,
            bio: '真实资料',
            role: 'USER',
            status: 'ACTIVE',
            noteCount: 1,
            followerCount: 12,
            followingCount: 3,
            likeReceivedCount: 8,
          },
        };
      }
      if (url.pathname.endsWith('/notes')) {
        return {
          data: {
            content: [{ id: 600, title: '真实公开笔记', content: '', userId: 42, status: 'APPROVED', visibility: 'PUBLIC', categoryId: 2, likeCount: 8 }],
            number: 0,
            size: 20,
            totalElements: 1,
            last: true,
          },
        };
      }
      if (url.pathname.endsWith('/users/9/following')) return { data: [] };
      if (url.pathname.endsWith('/follow') && request.method() === 'POST') {
        followAttempts += 1;
        return followAttempts === 1
          ? { status: 503, message: '关注服务暂时不可用' }
          : { data: null };
      }
      return null;
    });

    await page.goto('/profile/42');
    await expect(page.getByRole('heading', { name: '真实主页用户' })).toBeVisible();
    await expect(page.getByText('真实公开笔记')).toBeVisible();
    await expect(page.getByText('12', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关注', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: '关注服务暂时不可用' })).toBeVisible();
    await expect(page.getByRole('button', { name: '关注', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关注', exact: true }).click();
    await expect(page.getByRole('button', { name: '已关注', exact: true })).toBeVisible();
    expect(calls.filter((call) => call === 'POST /api/v1/follow')).toHaveLength(2);
  });

  test('带登录态访问 /profile/:id 会请求路由中的用户 id', async ({ page }) => {
    let profileRequestPath = '';
    await page.addInitScript(() => localStorage.setItem('token', 'real-e2e-token'));
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.includes('/users/') && url.pathname.endsWith('/profile')) {
        profileRequestPath = url.pathname;
        return {
          data: { id: 42, nickname: '路由用户 42', avatarUrl: null, bio: '测试资料', role: 'USER' },
        };
      }
      if (url.pathname.endsWith('/notes')) {
        return { data: { items: [], nextCursor: null, hasMore: false, pageSize: 20 } };
      }
      return null;
    });

    await page.goto('/profile/42');
    await expect.poll(() => profileRequestPath).not.toBe('');
    expect(profileRequestPath).toMatch(/\/users\/42\/profile$/);
    await expect(page.getByRole('heading', { name: '路由用户 42' })).toBeVisible();

    const notesTab = page.getByRole('tab', { name: /笔记/ });
    await notesTab.focus();
    await notesTab.press('ArrowRight');
    await expect(page.getByRole('tab', { name: '赞过' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: '赞过' })).toBeFocused();
  });

  test('资料加载完成后立即展示，笔记慢请求只占用内容区', async ({ page }) => {
    let notesRequested = false;
    let releaseNotes: () => void = () => undefined;
    const notesGate = new Promise<void>((resolve) => { releaseNotes = resolve; });
    await mockApi(page, async (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/users/42/profile')) {
        return { data: { id: 42, nickname: '即时资料', avatarUrl: null, bio: '资料已返回', gender: 'UNKNOWN', role: 'USER', status: 'ACTIVE', noteCount: 1, followerCount: 2, followingCount: 3, likeReceivedCount: 4 } };
      }
      if (url.pathname.endsWith('/notes')) {
        notesRequested = true;
        await notesGate;
        return { data: { items: [{ id: 701, title: '稍后抵达的笔记', likeCount: 8, categoryId: 3 }], nextCursor: null, hasMore: false, pageSize: 20 } };
      }
      return null;
    });

    await page.goto('/profile/42');
    await expect.poll(() => notesRequested).toBe(true);
    try {
      await expect(page.getByRole('heading', { name: '即时资料' })).toBeVisible();
      await expect(page.getByLabel('正在加载用户笔记')).toBeVisible();
    } finally {
      releaseNotes();
    }
    await expect(page.getByText('稍后抵达的笔记')).toBeVisible();
  });

  test('本人可编辑资料并同步当前登录快照', async ({ page }) => {
    const updateQuery: Record<string, string> = {};
    await page.addInitScript(() => {
      localStorage.setItem('token', 'owner-token');
      localStorage.setItem('user', JSON.stringify({ id: 42, nickname: '旧昵称', avatarUrl: null, bio: '旧简介', role: 'USER' }));
    });
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/users/me') && request.method() === 'PUT') {
        url.searchParams.forEach((value, key) => { updateQuery[key] = value; });
        return { data: { id: 42, nickname: '新昵称', avatarUrl: null, bio: '新的个人简介', gender: 'OTHER', role: 'USER', status: 'ACTIVE' } };
      }
      if (url.pathname.endsWith('/users/42/profile')) {
        return { data: { id: 42, nickname: '旧昵称', avatarUrl: null, bio: '旧简介', gender: 'UNKNOWN', role: 'USER', status: 'ACTIVE', noteCount: 0, followerCount: 2, followingCount: 3, likeReceivedCount: 5 } };
      }
      if (url.pathname.endsWith('/notes')) return { data: { items: [], nextCursor: null, hasMore: false, pageSize: 20 } };
      return null;
    });

    await page.goto('/profile/42');
    await page.getByRole('button', { name: '编辑资料' }).click();
    const form = page.getByRole('form', { name: '编辑个人资料' });
    await form.getByLabel('昵称').fill('新昵称');
    await form.getByLabel('简介').fill('新的个人简介');
    await form.getByLabel('性别').selectOption('OTHER');
    await form.getByRole('button', { name: '保存资料' }).click();

    await expect(page.getByRole('heading', { name: '新昵称' })).toBeVisible();
    expect(updateQuery).toEqual({ nickname: '新昵称', bio: '新的个人简介', gender: 'OTHER' });
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('user') || '{}').nickname)).toBe('新昵称');
    await expect(page.locator('a[href="/profile/42"]').filter({ hasText: '新昵称' })).toHaveCount(1);
  });

  test('旧资料保存响应不会改写客户端已导航到的新用户', async ({ page }) => {
    // 保存 42 期间导航到 43，再释放旧响应；新页面和 localStorage 都不能收到 42 的资料。
    let saveStarted = false;
    let saveFinished = false;
    let releaseSave: () => void = () => undefined;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    await page.addInitScript(() => {
      localStorage.setItem('token', 'owner-token');
      localStorage.setItem('user', JSON.stringify({ id: 42, nickname: '本人', avatarUrl: null, bio: '', role: 'USER' }));
    });
    await mockApi(page, async (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/users/me') && request.method() === 'PUT') {
        saveStarted = true;
        await saveGate;
        saveFinished = true;
        return { data: { id: 42, nickname: '旧请求的新昵称', avatarUrl: null, bio: '', gender: 'UNKNOWN', role: 'USER', status: 'ACTIVE' } };
      }
      const profileMatch = url.pathname.match(/\/users\/(42|43)\/profile$/);
      if (profileMatch) {
        const id = Number(profileMatch[1]);
        return { data: { id, nickname: id === 42 ? '本人' : '路由用户 43', avatarUrl: null, bio: '', gender: 'UNKNOWN', role: 'USER', status: 'ACTIVE', noteCount: 0, followerCount: id, followingCount: 0, likeReceivedCount: 0 } };
      }
      if (url.pathname.endsWith('/users/42/following')) return { data: [] };
      if (url.pathname.endsWith('/notes')) return { data: { items: [], nextCursor: null, hasMore: false, pageSize: 20 } };
      return null;
    });

    await page.goto('/profile/42');
    await page.getByRole('button', { name: '编辑资料' }).click();
    await page.getByRole('form', { name: '编辑个人资料' }).getByLabel('昵称').fill('旧请求的新昵称');
    await page.getByRole('form', { name: '编辑个人资料' }).getByRole('button', { name: '保存资料' }).click();
    await expect.poll(() => saveStarted).toBe(true);

    await navigateViaProfileLink(page, 43);
    await expect(page.getByRole('heading', { name: '路由用户 43' })).toBeVisible();
    await expect(page.getByRole('form', { name: '编辑个人资料' })).toHaveCount(0);
    releaseSave();
    await expect.poll(() => saveFinished).toBe(true);
    await expect(page.getByRole('heading', { name: '路由用户 43' })).toBeVisible();
  });

  test('旧关注响应不会改写客户端已导航到的新用户', async ({ page }) => {
    // 延迟 toggle 响应验证 latestRouteIdRef：按钮 pending 和粉丝数都只能属于发起时的 route。
    let followStarted = false;
    let followFinished = false;
    let releaseFollow: () => void = () => undefined;
    const followGate = new Promise<void>((resolve) => { releaseFollow = resolve; });
    await page.addInitScript(() => {
      localStorage.setItem('token', 'reader-token');
      localStorage.setItem('user', JSON.stringify({ id: 9, nickname: '读者', avatarUrl: null, bio: '', role: 'USER' }));
    });
    await mockApi(page, async (request) => {
      const url = new URL(request.url());
      const profileMatch = url.pathname.match(/\/users\/(42|43)\/profile$/);
      if (profileMatch) {
        const id = Number(profileMatch[1]);
        return { data: { id, nickname: id === 42 ? '关注用户 42' : '关注用户 43', avatarUrl: null, bio: '', gender: 'UNKNOWN', role: 'USER', status: 'ACTIVE', noteCount: 0, followerCount: 10, followingCount: 0, likeReceivedCount: 0 } };
      }
      if (url.pathname.endsWith('/users/9/following')) return { data: [] };
      if (url.pathname.endsWith('/follow') && request.method() === 'POST') {
        followStarted = true;
        await followGate;
        followFinished = true;
        return { status: 503, message: '旧用户关注失败' };
      }
      if (url.pathname.endsWith('/notes')) return { data: { items: [], nextCursor: null, hasMore: false, pageSize: 20 } };
      return null;
    });

    await page.goto('/profile/42');
    await expect(page.getByRole('heading', { name: '关注用户 42' })).toBeVisible();
    await page.getByRole('button', { name: '关注', exact: true }).click();
    await expect.poll(() => followStarted).toBe(true);

    await navigateViaProfileLink(page, 43);
    await expect(page.getByRole('heading', { name: '关注用户 43' })).toBeVisible();
    await expect(page.getByRole('button', { name: '关注', exact: true })).toBeVisible();
    releaseFollow();
    await expect.poll(() => followFinished).toBe(true);
    await expect(page.getByRole('heading', { name: '关注用户 43' })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: '旧用户关注失败' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '关注', exact: true })).toBeVisible();
  });
});
