import { expect, test } from '@playwright/test';

import { failAllApiRequests, mockApi } from './helpers';

test.describe('登录页可访问性回归', () => {
  test('只展示真实可用的操作，并为凭证字段提供稳定名称', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/login');

    const email = page.getByLabel('邮箱', { exact: true });
    const password = page.getByLabel('密码', { exact: true });

    await expect(email).toBeVisible();
    await expect(email).toHaveAttribute('name', 'email');
    await expect(email).toHaveAttribute('autocomplete', 'email');
    await expect(password).toBeVisible();
    await expect(password).toHaveAttribute('name', 'password');
    await expect(password).toHaveAttribute('autocomplete', 'current-password');
    await expect(page.getByText('忘记密码？', { exact: true })).toHaveCount(0);
    await expect(page.getByText('登录即表示同意', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /服务条款|隐私政策/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /服务条款|隐私政策/ })).toHaveCount(0);

    await page.getByRole('button', { name: '注册', exact: true }).click();
    await expect(password).toHaveAttribute('autocomplete', 'new-password');
  });

  test('密码显隐按钮可通过键盘操作并公开当前状态', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/login');

    const password = page.getByLabel('密码', { exact: true });
    const toggle = page.locator('button[aria-controls="password"]');

    await expect(password).toHaveAttribute('type', 'password');
    await expect(toggle).toHaveAccessibleName('显示密码');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.focus();
    await expect(toggle).toBeFocused();
    await toggle.press('Enter');
    await expect(password).toHaveAttribute('type', 'text');
    await expect(toggle).toHaveAccessibleName('隐藏密码');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  });

  test('字段校验错误与输入框建立可访问关联', async ({ page }) => {
    await failAllApiRequests(page);
    await page.goto('/login');

    const form = page.locator('form');
    const email = page.getByLabel('邮箱', { exact: true });
    const password = page.getByLabel('密码', { exact: true });

    await expect(email).toHaveAttribute('aria-invalid', 'false');
    await expect(password).toHaveAttribute('aria-invalid', 'false');
    await form.getByRole('button', { name: '登录', exact: true }).click();
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(email).toHaveAttribute('aria-describedby', 'email-error');
    await expect(page.locator('#email-error')).toHaveText('请输入邮箱地址');
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expect(password).toHaveAttribute('aria-describedby', 'password-error');
    await expect(page.locator('#password-error')).toHaveText('请输入密码');
  });

  test('认证接口错误通过 alert 立即暴露', async ({ page }) => {
    await mockApi(page, (request) => {
      if (new URL(request.url()).pathname.endsWith('/auth/login')) {
        return { status: 401, message: '邮箱或密码错误' };
      }
      return null;
    });
    await page.goto('/login');

    await page.getByLabel('邮箱', { exact: true }).fill('reader@example.com');
    await page.getByLabel('密码', { exact: true }).fill('wrong-password');
    await page.locator('form').getByRole('button', { name: '登录', exact: true }).click();

    await expect(page.getByRole('alert').filter({ hasText: '邮箱或密码错误' })).toContainText('邮箱或密码错误');
  });
});
