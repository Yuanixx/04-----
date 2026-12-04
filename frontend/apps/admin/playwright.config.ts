import { defineConfig, devices } from '@playwright/test';

// 运营后台 live smoke：单个桌面 Chrome 视口串行执行，直连 vite dev（3001，``/api`` 代理到后端 8082）。
// E2E_BASE_URL 指向已有实例时不再拉起 webServer；PW_SKIP_WEBSERVER=1 供外部编排显式跳过。
// 该套件只验证“ADMIN 能登录并访问各业务页、能退出”这一条活链路，不做像素级断言。

const baseURL = (process.env.E2E_BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const target = new URL(baseURL);
const isLocalTarget = ['127.0.0.1', 'localhost'].includes(target.hostname);

export default defineConfig({
  testDir: '../../../tests/admin/e2e',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  // 单 worker：与 Web 矩阵一致，避免多个上下文同时打同一个 vite dev 与后端会话。
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: '../../../tests/reports/admin/playwright', open: 'never' }],
  ],
  use: {
    baseURL,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    colorScheme: 'light',
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
    video: 'retain-on-failure',
  },
  outputDir: '../../../tests/results/admin/playwright',
  projects: [
    {
      name: 'desktop-chrome',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer:
    process.env.PW_SKIP_WEBSERVER === '1' || !isLocalTarget
      ? undefined
      : {
          // 显式 --host 绑定：vite 默认只监听 ::1，Playwright 走 127.0.0.1 会连不上。
          command: `pnpm exec vite --host ${target.hostname} --port ${target.port || '3001'} --strictPort`,
          url: baseURL,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          stdout: 'pipe',
          stderr: 'pipe',
        },
});
