// SEO 契约测试直接读取生成后的文档和 metadata，不依赖浏览器渲染。覆盖“配置生产
// 域名”和“本地未配置”两条路径，核心失败场景是 localhost 泄漏、私有页被索引、
// 反向代理 base path 丢失以及环境变量在用例后未恢复。
import { expect, test } from '@playwright/test';
import { getAbsoluteSiteUrl } from '../../../frontend/apps/web/app/site-url';

test.describe('SEO 基础设施', () => {
  test('robots 与 sitemap 返回合法公共爬取入口', async ({ request }) => {
    // 未配置站点 URL 时允许空 sitemap，但绝不能为凑绝对链接而输出 localhost。
    const configuredSiteUrl = process.env.SITE_URL?.trim() || process.env.NEXT_PUBLIC_SITE_URL?.trim();
    if (process.env.CI) {
      expect(configuredSiteUrl, 'CI 必须显式提供 SITE_URL').toBeTruthy();
    }

    const robots = await request.get('/robots.txt');
    expect(robots.ok()).toBeTruthy();
    const robotsBody = await robots.text();
    expect(robotsBody).toMatch(/User-Agent: \*/i);
    expect(robotsBody).toContain('Allow: /');
    expect(robotsBody).toContain('Disallow: /api/');
    expect(robotsBody).not.toContain('localhost');

    const sitemap = await request.get('/sitemap.xml');
    expect(sitemap.ok()).toBeTruthy();
    const sitemapBody = await sitemap.text();
    expect(sitemapBody).toContain('<urlset');
    expect(sitemapBody).not.toContain('localhost');
    if (configuredSiteUrl) {
      expect(robotsBody).toContain(`Sitemap: ${getAbsoluteSiteUrl('/sitemap.xml')}`);
      expect(sitemapBody).toContain('<loc>');
      expect(sitemapBody).toContain(`<loc>${getAbsoluteSiteUrl('/')}</loc>`);
    } else {
      expect(robotsBody).not.toContain('Sitemap:');
      expect(sitemapBody).not.toContain('<loc>');
    }
  });

  test('公共首页与私有路由元数据边界清晰', async ({ request }) => {
    // 首页必须可索引；账号工作流和仍由客户端判定资源真伪的动态页必须 noindex/nofollow。
    const home = await request.get('/');
    expect((await home.text())).toContain('Moment 发现美好生活');

    for (const path of ['/login', '/publish', '/notifications', '/note/7', '/profile/7']) {
      const response = await request.get(path);
      const body = await response.text();
      expect(response.ok()).toBeTruthy();
      expect(body).toMatch(/name="robots"[^>]+content="[^\"]*noindex[^\"]*nofollow/);
    }

    // `/admin` 是跨应用入口；禁止跟随配置的外部目标，避免 SEO 验收误连 Admin。
    const admin = await request.get('/admin', { maxRedirects: 0 });
    expect(admin.status()).toBe(307);
  });

  test('首页输出 canonical 与可抓取的社交分享图片', async ({ page, request }) => {
    const configuredSiteUrl = process.env.SITE_URL?.trim() || process.env.NEXT_PUBLIC_SITE_URL?.trim();
    await page.goto('/');

    const canonical = page.locator('link[rel="canonical"]');
    if (configuredSiteUrl) {
      const canonicalUrl = await canonical.getAttribute('href');
      expect(canonicalUrl).toBeTruthy();
      expect(new URL(canonicalUrl as string).toString()).toBe(
        new URL(getAbsoluteSiteUrl('/') as string).toString(),
      );
    } else {
      await expect(canonical).toHaveCount(0);
    }

    const imageUrls = await Promise.all([
      page.locator('meta[property="og:image"]').getAttribute('content'),
      page.locator('meta[name="twitter:image"]').getAttribute('content'),
    ]);

    for (const imageUrl of imageUrls) {
      expect(imageUrl).toBeTruthy();
      const parsedImageUrl = new URL(imageUrl as string, page.url());
      if (configuredSiteUrl) {
        expect(parsedImageUrl.origin).toBe(new URL(configuredSiteUrl).origin);
      }
      // 标签必须写部署域名；验收时把同一路径映射回本地 server，禁止请求示例外站。
      const image = await request.get(`${parsedImageUrl.pathname}${parsedImageUrl.search}`);
      expect(image.ok()).toBeTruthy();
      expect(image.headers()['content-type']).toMatch(/^image\/png\b/i);
      expect((await image.body()).byteLength).toBeGreaterThan(0);
    }
  });

  test('配置站点域名时生成带部署路径的绝对 URL', () => {
    // 修改 process.env 后在 finally 恢复，避免串行测试把虚构域名带入后续构建断言。
    const previousSiteUrl = process.env.SITE_URL;
    const previousPublicSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;

    try {
      process.env.SITE_URL = 'https://moment.example/community/';
      delete process.env.NEXT_PUBLIC_SITE_URL;

      expect(getAbsoluteSiteUrl('/')).toBe('https://moment.example/community/');
      expect(getAbsoluteSiteUrl('/search')).toBe('https://moment.example/community/search');
      expect(getAbsoluteSiteUrl('/note/7')).toBe('https://moment.example/community/note/7');

      process.env.SITE_URL = 'https://moment.example//evil.example/';
      // 双斜杠只被规范化为同源路径，不能把看似 hostname 的 segment 解析成新 origin。
      expect(getAbsoluteSiteUrl('/search')).toBe('https://moment.example/evil.example/search');
    } finally {
      if (previousSiteUrl === undefined) delete process.env.SITE_URL;
      else process.env.SITE_URL = previousSiteUrl;
      if (previousPublicSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = previousPublicSiteUrl;
    }
  });
});
