import { expect, test } from '@playwright/test';

// 登录、注册和发布流程的 E2E 契约覆盖前端校验、成功后的凭证持久化以及
// multipart 图片/JSON 发布请求。用例在提交前后等待可观察 UI 状态，避免竞态；
// API mock 返回与后端相同的响应信封，确保 service 解包和错误提示都被实际执行。
import { failAllApiRequests, mockApi } from './helpers';

test.describe('登录与注册', () => {
  // 覆盖客户端校验、真实会话持久化、安全重定向和失败不落 token 四层认证边界。
  test('空表单和短密码会被前端拦截', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/login');
    const form = page.locator('form');

    await form.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByText('请输入邮箱地址')).toBeVisible();
    await expect(page.getByText('请输入密码')).toBeVisible();

    await page.getByPlaceholder('请输入邮箱').fill('reader@example.com');
    await page.getByPlaceholder('请输入密码').fill('12345');
    await form.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByText('密码至少 6 个字符')).toBeVisible();
  });

  test('成功登录保存真实凭证并进入首页', async ({ page }) => {
    let requestBody: unknown;
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/auth/login')) {
        requestBody = request.postDataJSON();
        return {
          data: {
            userId: 7,
            accessToken: 'e2e-access-token',
            refreshToken: 'e2e-refresh-token',
            expiresIn: 3600,
            profile: { id: 7, nickname: 'E2E 用户', avatarUrl: null, bio: '', role: 'USER' },
          },
        };
      }
      return null;
    });
    await page.goto('/login');

    await page.getByPlaceholder('请输入邮箱').fill('reader@example.com');
    await page.getByPlaceholder('请输入密码').fill('correct-password');
    await page.locator('form').getByRole('button', { name: '登录', exact: true }).click();

    await expect(page).toHaveURL(/\/$/);
    expect(requestBody).toEqual({ email: 'reader@example.com', password: 'correct-password' });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('token'))).toBe('e2e-access-token');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('refreshToken'))).toBe('e2e-refresh-token');
  });

  test('成功登录只遵循站内 next 参数并返回原页面', async ({ page }) => {
    // `next` 是开放重定向高风险入口：只允许同源绝对路径，协议相对 URL 必须拒绝。
    await mockApi(page, (request) => {
      if (new URL(request.url()).pathname.endsWith('/auth/login')) {
        return {
          data: {
            userId: 7,
            accessToken: 'e2e-next-token',
            refreshToken: 'e2e-next-refresh-token',
            expiresIn: 3600,
            profile: { id: 7, nickname: 'E2E 用户', avatarUrl: null, bio: '', role: 'USER' },
          },
        };
      }
      return null;
    });

    await page.goto('/login?next=%2Fnotifications');
    await page.getByPlaceholder('请输入邮箱').fill('reader@example.com');
    await page.getByPlaceholder('请输入密码').fill('correct-password');
    await page.locator('form').getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/\/notifications$/);

    await page.goto('/login?next=https%3A%2F%2Fexample.com%2Fsteal');
    await page.getByPlaceholder('请输入邮箱').fill('reader@example.com');
    await page.getByPlaceholder('请输入密码').fill('correct-password');
    await page.locator('form').getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('注册链接的 mode 参数直接打开注册表单', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/login?mode=register');

    const form = page.locator('form');
    await expect(form.getByRole('button', { name: '注册', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '忘记密码？' })).toBeHidden();
  });

  test('@security 401 凭证错误不能创建 mock 登录态', async ({ page }) => {
    // 失败场景：后端明确拒绝凭证后，localStorage 三项仍为空且页面停留在登录表单。
    await mockApi(page, (request) => {
      if (new URL(request.url()).pathname.endsWith('/auth/login')) {
        return { status: 401, message: '邮箱或密码错误' };
      }
      return null;
    });
    await page.goto('/login');

    await page.getByPlaceholder('请输入邮箱').fill('reader@example.com');
    await page.getByPlaceholder('请输入密码').fill('wrong-password');
    await Promise.all([
      page.waitForRequest((request) => request.url().includes('/auth/login')),
      page.locator('form').getByRole('button', { name: '登录', exact: true }).click(),
    ]);
    await page.waitForTimeout(500);

    await expect(page).toHaveURL(/\/login(?:\?|$)/);
    await expect(page.getByText('邮箱或密码错误')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('token'))).toBeNull();
  });

  test('退出登录会撤销服务端 session 并清除本地 refresh token', async ({ page }) => {
    let logoutAuthorization = '';
    await page.addInitScript(() => {
      localStorage.setItem('token', 'logout-access-token');
      localStorage.setItem('refreshToken', 'logout-refresh-token');
      localStorage.setItem('user', JSON.stringify({ id: 7, nickname: '待退出用户', role: 'USER' }));
    });
    await mockApi(page, (request) => {
      if (new URL(request.url()).pathname.endsWith('/auth/logout')) {
        logoutAuthorization = request.headers().authorization || '';
        return { data: null };
      }
      return null;
    });

    await page.goto('/publish');
    await page.getByRole('button', { name: '退出', exact: true }).click();

    await expect(page).toHaveURL(/\/login$/);
    expect(logoutAuthorization).toBe('Bearer logout-access-token');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('token'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('refreshToken'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('user'))).toBeNull();
  });
});

test.describe('发布笔记', () => {
  // 发布用例把媒体上传与笔记 JSON 分开验证，确保 blob: 预览从不越过持久化边界。
  test('标题、正文、标签和可见性形成正确发布请求', async ({ page }) => {
    let createPayload: unknown;
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/notes') && request.method() === 'POST') {
        createPayload = request.postDataJSON();
        return {
          data: {
            id: 501,
            title: 'E2E 发布标题',
            content: 'E2E 正文',
            userId: 1,
            visibility: 'PRIVATE',
            status: 'PUBLISHED',
            categoryId: null,
            locationLat: null,
            locationLng: null,
            createdAt: '2026-07-16T00:00:00Z',
            updatedAt: '2026-07-16T00:00:00Z',
          },
        };
      }
      return null;
    });
    await page.goto('/publish');

    const publishHeader = page.getByRole('heading', { name: '发布笔记' }).locator('..');
    const publishButton = publishHeader.getByRole('button', { name: '发布', exact: true });
    await expect(publishButton).toBeDisabled();
    await page.getByPlaceholder('给笔记起个标题...').fill('E2E 发布标题');
    await page.getByPlaceholder('写点什么… 分享你的故事、想法、经验').fill('E2E 正文');
    const tagInput = page.getByPlaceholder('输入标签后回车');
    await tagInput.fill('测试');
    await tagInput.press('Enter');
    await page.getByRole('button', { name: '私密', exact: true }).click();
    await expect(publishButton).toBeEnabled();
    await publishButton.click();

    await expect(page).toHaveURL(/\/$/);
    expect(createPayload).toEqual({
      title: 'E2E 发布标题',
      content: 'E2E 正文',
      visibility: 'PRIVATE',
      tags: ['测试'],
    });
  });

  test('发布 API 中断时保留草稿并显示错误', async ({ page }) => {
    // 失败后标题/正文仍可编辑，避免网络抖动造成用户输入丢失。
    await failAllApiRequests(page);
    await page.goto('/publish');

    const title = page.getByPlaceholder('给笔记起个标题...');
    await title.fill('请保留这份草稿');
    await page.getByRole('heading', { name: '发布笔记' }).locator('..').getByRole('button', { name: '发布', exact: true }).click();

    await expect(page.getByText('Network unavailable')).toBeVisible();
    await expect(title).toHaveValue('请保留这份草稿');
    await expect(page).toHaveURL(/\/publish$/);
  });

  test('图片上传 API 中断时标记失败并阻止提交 blob 临时地址', async ({ page }) => {
    // 上传失败的 Object URL 仅供本机预览；创建笔记 endpoint 不应收到任何请求。
    const requests: string[] = [];
    page.on('request', (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
    await failAllApiRequests(page);
    await page.goto('/publish');
    const onePixelPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    await page.locator('input[type="file"]').setInputFiles({
      name: 'one-pixel.png',
      mimeType: 'image/png',
      buffer: onePixelPng,
    });

    await expect(page.getByRole('img', { name: '第 1 张图片' })).toBeVisible();
    await expect(page.getByText('上传失败', { exact: true })).toBeVisible();
    await expect(page.getByText(/1\s*\/\s*9 张/)).toBeVisible();
    await page.getByPlaceholder('给笔记起个标题...').fill('不能提交 blob 地址');
    await expect(
      page.getByRole('heading', { name: '发布笔记' }).locator('..').getByRole('button', { name: '发布', exact: true }),
    ).toBeDisabled();
    expect(requests.filter((request) => request.endsWith('/notes'))).toEqual([]);
    await page.getByRole('button', { name: '删除第 1 张图片' }).click();
    await expect(page.getByRole('img', { name: '第 1 张图片' })).toHaveCount(0);
  });

  test('图片上传成功后只提交后端持久 URL', async ({ page }) => {
    let uploadAuthorization = '';
    let createPayload: any;
    await page.addInitScript(() => localStorage.setItem('token', 'upload-token'));
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/media/images') && request.method() === 'POST') {
        uploadAuthorization = request.headers().authorization || '';
        return { data: { url: '/media/e2e-image.png' } };
      }
      if (url.pathname.endsWith('/notes') && request.method() === 'POST') {
        createPayload = request.postDataJSON();
        return { data: { id: 901, ...createPayload, userId: 7, status: 'PENDING' } };
      }
      return null;
    });
    await page.goto('/publish');
    const onePixelPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    await page.locator('input[type="file"]').setInputFiles({
      name: 'persisted.png',
      mimeType: 'image/png',
      buffer: onePixelPng,
    });
    await page.getByPlaceholder('给笔记起个标题...').fill('持久图片地址');
    await page.getByRole('heading', { name: '发布笔记' }).locator('..').getByRole('button', { name: '发布', exact: true }).click();

    await expect(page).toHaveURL(/\/$/);
    expect(uploadAuthorization).toBe('Bearer upload-token');
    expect(createPayload.images).toEqual([
      { url: '/media/e2e-image.png', width: 1, height: 1 },
    ]);
  });
});
