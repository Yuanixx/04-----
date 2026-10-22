import { defineConfig, devices } from '@playwright/test';

// Playwright 在桌面 Chrome、移动 Chrome 和移动 WebKit 三个视口执行同一套 e2e
// 契约。单 worker 是有意的：Next 开发服务器按需编译路由时，串行上下文可避免
// Turbopack manifest 竞争；CI 才启用重试。E2E_BASE_URL 可指向远程目标，此时
// webServer 不会重复拉起本地进程；PW_USE_PRODUCTION=1 则把命令切换到 start。

const baseURL = (process.env.E2E_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const target = new URL(baseURL);
const isLocalTarget = ['127.0.0.1', 'localhost'].includes(target.hostname);
// 仅在显式设置 PW_CHANNEL 时使用 channel；否则交给 Playwright 默认浏览器解析，
// 避免 CI 上 'chrome' 通道找不到可执行文件导致整个矩阵失败。
const channel = process.env.PW_CHANNEL;
const useProductionServer = process.env.PW_USE_PRODUCTION === '1';

export default defineConfig({
  testDir: '../../../tests/web/e2e',
  tsconfig: '../../../tests/web/tsconfig.json',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  // A single Next dev server compiles routes on demand. Serial browser contexts
  // avoid cross-project Turbopack manifest races while still covering both viewports.
  workers: 1,
  timeout: 30_000,
  expect: {
    timeout: 8_000,
  },
  reporter: [
    ['list'],
    ['html', { outputFolder: '../../../tests/reports/web/playwright', open: 'never' }],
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
  outputDir: '../../../tests/results/web/playwright',
projects: [
    {
      name: 'desktop-chrome',
      use: {
        ...devices['Desktop Chrome'],
        ...(channel ? { channel } : {}),
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'mobile-chrome',
      use: {
        ...devices['Pixel 7'],
        ...(channel ? { channel } : {}),
      },
    },
    {
      name: 'mobile-webkit',
      use: {
        ...devices['iPhone 15'],
        browserName: 'webkit',
      },
    },
  ],
  webServer:
    process.env.PW_SKIP_WEBSERVER === '1' || !isLocalTarget
      ? undefined
      : {
          command: `npm run ${useProductionServer ? 'start' : 'dev'} -- --hostname ${target.hostname} --port ${target.port || '3000'}`,
          url: baseURL,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          stdout: 'pipe',
          stderr: 'pipe',
        },
});
