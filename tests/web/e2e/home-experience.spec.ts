import { expect, test, type Locator, type Page } from '@playwright/test';

// 首页体验用例覆盖内容流、产品叙事和页脚。API 故意断开以验证离线热门流，
// 另有 mock 场景验证成功数据；固定视口与无横向溢出断言共同约束响应式布局。
import { expectNoHorizontalOverflow, failAllApiRequests, mockApi } from './helpers';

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

async function expectImagesLoaded(images: Locator) {
  await expect.poll(() => images.evaluateAll((elements) => elements.every((element) => {
    const image = element as HTMLImageElement;
    return image.complete && image.naturalWidth > 0;
  }))).toBe(true);
}

test.describe('首页推荐流', () => {
  // 本组把 API 故障作为常态输入，验证首页仍有内容、可导航且不会恢复旧开屏副作用。
  test('服务端首屏直接展示 12 条内容且首页图片真实加载', async ({ page }) => {
    await mockPicsumImages(page);
    await failAllApiRequests(page);
    const response = await page.goto('/');
    const initialHtml = await response?.text();

    expect(initialHtml?.match(/data-testid="feed-card"/g)).toHaveLength(12);
    expect(initialHtml).not.toContain('data-testid="feed-skeleton"');
    await expect(page.getByTestId('moment-opening')).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: '搜索笔记、用户、标签' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '精选推荐' })).toBeVisible();
    const carousel = page.getByTestId('featured-carousel');
    const featuredImages = carousel.locator('img');
    await expect(featuredImages).toHaveCount(3);
    await expect(carousel.locator('img[loading="eager"][fetchpriority="high"]')).toHaveCount(1);
    await expect(carousel.locator('img[loading="lazy"]')).toHaveCount(2);
    for (const source of await featuredImages.evaluateAll((images) => images.map((image) => image.getAttribute('src')))) {
      expect(source).toMatch(/^https:\/\/picsum\.photos\//);
    }
    await expectImagesLoaded(featuredImages);

    const firstFeedImage = page.getByTestId('feed-card').first().locator('img');
    await firstFeedImage.scrollIntoViewIfNeeded();
    await expect(firstFeedImage).toHaveAttribute(
      'src',
      /^https:\/\/picsum\.photos\//,
    );
    await expectImagesLoaded(firstFeedImage);
    await expect.poll(() => page.evaluate(() => ({
      body: document.body.style.overflow,
      html: document.documentElement.style.overflow,
    }))).toEqual({ body: '', html: '' });
  });

  test('已登录页脚隐藏注册入口并把我的指向个人主页', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('token', 'footer-access-token');
      localStorage.setItem('user', JSON.stringify({ id: 7, nickname: '页脚用户', role: 'USER' }));
    });
    await failAllApiRequests(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');

    const footer = page.getByTestId('moment-footer');
    await footer.scrollIntoViewIfNeeded();
    await expect(footer.getByRole('link', { name: '登录', exact: true })).toHaveCount(0);
    await expect(footer.getByRole('link', { name: '创建账号', exact: true })).toHaveCount(0);
    await expect(footer.getByRole('link', { name: '我的', exact: true })).toHaveAttribute('href', '/profile/7');
  });

  test('继续自动播放会释放按钮焦点并切换精选内容', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), '自动播放计时由桌面项目验证');
    await failAllApiRequests(page);
    await page.goto('/');

    const carousel = page.getByTestId('featured-carousel');
    // 先等待轮播自行前进一次，确认自动播放已生效，避免在慢速 CI 上把首次 3s
    // 定时器与后续暂停/继续动作挤进同一竞态窗口（该用例曾在 8081 时代同样偶发）。
    const initialId = await carousel.getAttribute('data-active-note-id');
    await expect.poll(() => carousel.getAttribute('data-active-note-id'), { timeout: 12_000 }).not.toBe(initialId);

    const pauseButton = page.getByRole('button', { name: '暂停自动播放' });
    await pauseButton.click();
    await page.getByRole('button', { name: '继续自动播放' }).click();
    // 恢复后必须把指针与焦点都移出轮播：hover/focus 任一残留都会让 autoPlaying
    // 继续为 false，历史上这条用例的偶发失败正是焦点停在按钮上、指针坐标仍落在轮播内。
    await page.evaluate(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
    });
    // hover 页脚：把指针移到轮播外的确定元素（避免 (1,1) 恰好落在全宽 hero 内）。
    await page.getByTestId('moment-footer').hover();
    await expect(page.getByRole('button', { name: '暂停自动播放' })).toBeVisible();

    const resumedId = await carousel.getAttribute('data-active-note-id');
    await expect.poll(() => carousel.getAttribute('data-active-note-id'), { timeout: 20_000 }).not.toBe(resumedId);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).not.toBe('继续自动播放');
  });

  test('能力区的手动控制会切换内容并停止自动轮换', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name.includes('mobile'), '定时暂停语义由桌面项目验证');
    await failAllApiRequests(page);
    await page.goto('/');

    const capabilities = page.getByTestId('moment-capabilities');
    await capabilities.scrollIntoViewIfNeeded();
    await page.getByRole('tab', { name: '保持新鲜' }).click();
    await expect(capabilities).toHaveAttribute('data-active-capability', 'rerank');
    await page.waitForTimeout(5_500);
    await expect(capabilities).toHaveAttribute('data-active-capability', 'rerank');
  });

  test('Plus 背景动画只在接近视口、页面可见且未减少动效时运行', async ({ page }) => {
    // 背景是自包含 CSS 动画：离屏或系统要求减少动效时必须完全停机，不允许后台空转。
    await failAllApiRequests(page);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');

    const section = page.getByTestId('moment-plus');
    const backdrop = page.getByTestId('moment-plus-backdrop');
    const playState = () => backdrop.evaluate((element) => getComputedStyle(element).animationPlayState);

    await section.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await expect(backdrop).toHaveAttribute('data-animated', 'true');
    await expect.poll(playState).toBe('running');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(backdrop).toHaveAttribute('data-animated', 'false');
    await expect.poll(playState).toBe('paused');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(backdrop).toHaveAttribute('data-animated', 'true');

    // 压到最矮视口并回到页首：区块远在 600px 观察边距之外，必须重新停机。
    await page.setViewportSize({ width: 1280, height: 320 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(backdrop).toHaveAttribute('data-animated', 'false');
    await expect.poll(playState).toBe('paused');
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 768, height: 900 },
    { width: 1440, height: 900 },
  ]) {
    test(`产品叙事与页脚在 ${viewport.width}px 完整呈现且不横向溢出`, async ({ page }, testInfo) => {
      // 同一内容在窄手机/平板/桌面三个断点验证，捕获长文案或固定宽度导致的溢出。
      test.skip(
        testInfo.project.name.includes('mobile') && viewport.width !== 390,
        '移动浏览器只执行 390px 产品叙事用例',
      );
      await failAllApiRequests(page);
      await page.setViewportSize(viewport);
      await page.goto('/');

      for (const testId of ['moment-capabilities', 'moment-plus', 'moment-footer']) {
        const section = page.getByTestId(testId);
        await section.scrollIntoViewIfNeeded();
        await expect(section).toBeVisible();
        const box = await section.boundingBox();
        expect(box?.width).toBeLessThanOrEqual(viewport.width + 1);
      }

      const footer = page.getByTestId('moment-footer');
      await expect(footer.locator('a[href^="/legal/"]')).toHaveCount(0);
      await expect(page.getByText('来自 Moment 体验样例')).toHaveCount(0);
      if (viewport.width < 768) {
        await footer.getByRole('button', { name: '法律', exact: true }).click();
        await expect(footer.getByTestId('footer-mobile-legal')).toContainText('Privacy Policy');
        await expect(footer.getByTestId('footer-mobile-legal')).toContainText('Terms of Use');
        await expect(footer.getByTestId('footer-mobile-legal')).toContainText('Cookie Policy');
      } else {
        await expect(footer.getByTestId('footer-desktop-legal')).toBeVisible();
        await expect(footer.getByTestId('footer-desktop-legal')).toContainText('Privacy Policy');
        await expect(footer.getByTestId('footer-desktop-legal')).toContainText('Terms of Use');
        await expect(footer.getByTestId('footer-desktop-legal')).toContainText('Cookie Policy');
      }
      await expectNoHorizontalOverflow(page);
    });
  }

  test('1440 API 延迟时保留五列预览且不会闪现空态', async ({ page }, testInfo) => {
    // 慢 feed 期间直接保留服务端预览；若空态先闪现，会造成 CLS 和错误反馈。
    test.skip(testInfo.project.name.includes('mobile'), '五列布局仅在 1440px 宽屏验证');
    await page.setViewportSize({ width: 1440, height: 900 });

    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => { releaseSession = resolve; });
    let markSessionStarted!: () => void;
    const sessionStarted = new Promise<void>((resolve) => { markSessionStarted = resolve; });
    let sessionMarked = false;

    await mockApi(page, async (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/feed/session') && request.method() === 'POST') {
        if (!sessionMarked) {
          sessionMarked = true;
          markSessionStarted();
        }
        await sessionGate;
        return {
          data: {
            sessionId: 'e2e-pending-feed',
            expiresAt: Date.now() + 60_000,
            userId: 0,
          },
        };
      }
      if (url.pathname.endsWith('/feed') && request.method() === 'GET') {
        return {
          data: {
            items: Array.from({ length: 12 }, (_, index) => ({
              noteId: 7_000 + index,
              score: 1 - index / 100,
              title: `五列推荐 ${index + 1}`,
              coverUrl: null,
              authorName: '布局测试',
              authorAvatar: null,
              likeCount: index,
              commentCount: 0,
              category: '推荐',
            })),
            nextCursor: null,
            hasMore: false,
            channelCounts: { 推荐: 12 },
            timing: {},
          },
        };
      }
      return null;
    });

    try {
      await page.goto('/');
      await sessionStarted;

      const feedGrid = page.getByTestId('feed-grid');
      await expect(feedGrid).toBeVisible();
      await expect(page.getByTestId('feed-skeleton')).toHaveCount(0);
      await expect(page.getByTestId('feed-card')).toHaveCount(12);
      await expect(page.getByText('这个分类暂时没有内容')).toHaveCount(0);
      await expect.poll(() => feedGrid.evaluate((element) => getComputedStyle(element).columnCount)).toBe('5');

      releaseSession();
      await expect(feedGrid).toBeVisible();
      await expect.poll(() => feedGrid.evaluate((element) => getComputedStyle(element).columnCount)).toBe('5');
      await expect(page.getByText('这个分类暂时没有内容')).toHaveCount(0);
    } finally {
      releaseSession();
    }
  });

  test('首页触底后使用同一 session 和 nextCursor 请求下一页', async ({ page }) => {
    const cursors: Array<string | null> = [];
    await mockApi(page, (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/feed/session')) {
        return { data: { sessionId: 'paged-feed', expiresAt: Date.now() + 60_000, userId: 0 } };
      }
      if (url.pathname.endsWith('/feed')) {
        const cursor = url.searchParams.get('cursor');
        cursors.push(cursor);
        const secondPage = cursor === 'page-2';
        return {
          data: {
            items: [{
              noteId: secondPage ? 9002 : 9001,
              score: 1,
              title: secondPage ? '第二页笔记' : '第一页笔记',
              coverUrl: null,
              authorName: '分页作者',
              authorAvatar: null,
              likeCount: 0,
              commentCount: 0,
              category: '推荐',
            }],
            nextCursor: secondPage ? null : 'page-2',
            hasMore: !secondPage,
            channelCounts: { hot: 1 },
            timing: {},
          },
        };
      }
      return null;
    });

    await page.goto('/');
    await expect(page.getByText('第一页笔记')).toBeVisible();
    await page.getByTestId('feed-sentinel').scrollIntoViewIfNeeded();
    await expect(page.getByText('第二页笔记')).toBeVisible();
    expect(cursors).toEqual([null, 'page-2']);
    await expect(page.getByTestId('feed-card')).toHaveCount(2);
  });
});
