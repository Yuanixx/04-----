import { expect, test } from '@playwright/test';

/**
 * 运营后台 live smoke：真实后端 + 真实 ADMIN 会话。
 *
 * 前置条件（CI 的 admin-live-smoke job 负责准备）：
 * 1. backend/ts-app 已迁移并以默认 ES 关闭状态运行在 127.0.0.1:8082；
 * 2. 存在一个 role=ADMIN 的账号，凭证通过 ADMIN_SMOKE_EMAIL / ADMIN_SMOKE_PASSWORD 传入；
 * 3. 管理端 vite dev 在 127.0.0.1:3001，``/api`` 代理到后端。
 *
 * 断言范围：登录表单可用 -> 进入看板壳层 -> 五个业务页可切换 -> 退出回到登录页。
 * 不做像素/文案快照，避免后台视觉迭代让门禁变成噪声。
 */
const email = process.env.ADMIN_SMOKE_EMAIL ?? 'admin@example.com';
const password = process.env.ADMIN_SMOKE_PASSWORD ?? 'admin-smoke-pass-123';

test.describe('运营后台 live smoke', () => {
  test('ADMIN 登录后可切换全部业务页并退出', async ({ page }) => {
    // 1. 登录页：品牌标题与表单都渲染，说明前端可独立启动且 API 根路径可达。
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Moment 运营后台' }),
    ).toBeVisible();

    // 2. 用真实 ADMIN 凭证登录；成功后壳层出现侧边导航与看板标题。
    // 页头与页面正文各有一个 h4，统一用 .page-heading 限定到正文标题，避免严格模式歧义。
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: '登录运营后台' }).click();
    await expect(page.locator('.admin-sider')).toBeVisible();
    await expect(page.locator('.page-heading h4')).toHaveText('数据看板');

    // 3. 逐个切换业务页：菜单点击后标题必须跟随，验证 lazy chunk 与权限接口都可加载。
    const pages = ['推荐配置', '审核管理', '用户管理', 'A/B 实验'];
    for (const title of pages) {
      await page.locator('.ant-menu-item', { hasText: title }).click();
      await expect(page.locator('.page-heading h4')).toHaveText(title);
    }

    // 4. 退出：本地会话清除并回到登录页。
    await page.getByRole('button', { name: '退出' }).click();
    await expect(
      page.getByRole('button', { name: '登录运营后台' }),
    ).toBeVisible();
  });
});
