import { expect, type Page, type Request } from '@playwright/test';

// E2E helpers：页面级验收的公共工具层。
// ①被测对象：Next.js 前端页面在真实浏览器中的渲染行为
//   （标题、正文、布局溢出、运行时报错），而非后端逻辑本身。
// ②体系位置：Playwright E2E 的 helper 层，位于各 spec 之下，提供四类
//   能力：断网降级模拟、API 路由 mock、运行时错误收集、文档健康基线。
// ③依赖与 mock 边界：所有 /api/v1 请求（含 Next 同源代理）被 page.route
//   拦截，绝不触达真实后端；picsum.photos 占位图放行真实网络，仅豁免
//   其报错噪音。
// ④关键设计决策：mock 统一补齐 CORS 头与 {code,message,data,timestamp}
//   信封，使前端代码在测试与生产之间零分支；handler 返回 null 表示该
//   请求应当失败，用于驱动前端错误态 UI 的回归。
// ⑤运行方式：npx playwright test 执行 spec 时按需导入，不参与生产构建。
//
// E2E helper 将后端依赖收敛为可控的路由契约：API_URL 匹配任意 origin 下的
// /api/v1 请求（包括 Next 同源代理），mockApi 为预检和业务响应补齐 CORS 与统一响应信封。测试可以选择
// failAllApiRequests 验证离线降级，也可以按 Request 方法和 URL 返回最小数据集。
// 运行时错误监听器主动过滤 HMR、favicon、占位图和故意失败的 API，剩余错误才算
// 页面回归；expectHealthyDocument 还固定标题、非空 body 与水平溢出作为基础契约。

// 匹配任意 origin 下的 /api/v1 路径：同时覆盖直连后端与 Next 同源代理，
// 因此 mock 规则与页面实际请求路径无关，spec 无需关心部署拓扑。
const API_URL = /^https?:\/\/[^/]+\/api\/v1(?:\/.*)?$/;

// handler 返回契约：三个字段均可选，data 用 unknown 强迫 spec 在断言前
// 明确响应体形状，避免 any 式透传掩盖前端解析错误。
interface MockApiResponse {
  status?: number;
  data?: unknown;
  message?: string;
}

// 业务路由处理器：入参是拦截到的 Playwright Request；返回 null 表示
// 该请求按连接拒绝处理（模拟后端故障），支持异步实现。
type ApiHandler = (request: Request) => MockApiResponse | null | Promise<MockApiResponse | null>;

// 与后端网关一致的 CORS 白名单：放行鉴权相关头（Authorization/X-User-Id），
// 否则浏览器预检先失败，业务请求根本到不了 handler。
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-User-Id',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

/**
 * 拦截全部 /api/v1 请求并以 connectionrefused 中止，模拟后端彻底不可达。
 *
 * 用于验证页面的离线降级与错误提示路径。副作用：注册 page 级路由，
 * 必须在页面导航之前调用才能拦到首屏请求。
 */
export async function failAllApiRequests(page: Page): Promise<void> {
  await page.route(API_URL, async (route) => {
    await route.abort('connectionrefused');
  });
}

/**
 * 按 handler 契约 mock 所有 /api/v1 流量，并统一包装响应信封。
 *
 * @param page 当前 Playwright Page。
 * @param handler 决定每个请求的响应；返回 null 表示中止该请求以模拟故障。
 * @remarks OPTIONS 预检固定回 204+CORS；2xx 包成 code=0 成功信封，
 *          其余包成 code=status 失败信封，与真实网关行为对齐，
 *          因此前端解析逻辑无需感知自己跑在测试环境。
 */
export async function mockApi(page: Page, handler: ApiHandler): Promise<void> {
  await page.route(API_URL, async (route) => {
    const request = route.request();

    // 跨域业务请求前浏览器先发 OPTIONS 预检：必须短路应答，
    // 否则预检失败，真正的 handler 永远不会被走到。
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    const response = await handler(request);
    // handler 返回 null 视为"此接口故意失败"：按连接拒绝中止，
    // 驱动前端走 catch 分支渲染错误态 UI。
    if (!response) {
      await route.abort('connectionrefused');
      return;
    }

    // 信封契约：code=0 是前端判定业务成功的唯一依据；失败信封把
    // HTTP 状态复制进 code，timestamp 由 mock 生成以免断言依赖时钟。
    const status = response.status ?? 200;
    const body = status >= 200 && status < 300
      ? {
          code: 0,
          message: response.message ?? 'ok',
          data: response.data,
          timestamp: Date.now(),
        }
      : {
          code: status,
          message: response.message ?? 'Request failed',
          data: response.data ?? null,
          timestamp: Date.now(),
        };

    await route.fulfill({
      status,
      contentType: 'application/json',
      headers: corsHeaders,
      body: JSON.stringify(body),
    });
  });
}

/**
 * 注册 pageerror 与 console.error 监听器，收集页面运行期错误文本。
 *
 * @param page 目标 Page。
 * @returns 错误字符串数组（引用透出，后续导航持续累积）。
 * @remarks pageerror 一律记录（未捕获异常必然是缺陷）；console.error
 *          先过噪音白名单再记录，白名单必须与测试故意制造的失败
 *          一一对应：多滤会漏报真缺陷，少滤会造成用例误报。
 */
export function trackRuntimeErrors(page: Page): string[] {
  const errors: string[] = [];

  // pageerror 是未捕获异常：任何出现都代表页面崩溃级缺陷，不过滤。
  page.on('pageerror', (error) => {
    errors.push(`[pageerror] ${error.message}`);
  });

  page.on('console', (message) => {
    if (message.type() !== 'error') return;

    const text = message.text();
    const source = message.location().url;
    // 四类已知噪音：dev 热更新心跳、favicon 404、外部占位图加载失败、
    // 被 mock 故意中止的 API。它们由测试环境自身制造，不代表页面回归。
    const isDevHotReloadNoise = text.includes('/_next/webpack-hmr');
    const isMissingFavicon = source.endsWith('/favicon.ico');
    const isExternalPlaceholder = source.includes('picsum.photos');
    const isDeliberatelyFailedApi = API_URL.test(source);

    if (isDevHotReloadNoise || isMissingFavicon || isExternalPlaceholder || isDeliberatelyFailedApi) return;
    errors.push(`[console] ${text}${source ? ` (${source})` : ''}`);
  });

  return errors;
}

/**
 * 断言文档无水平溢出：scrollWidth 超出 clientWidth 不得超过 1px。
 *
 * 用 expect.poll 轮询而非立即断言：字体与图片异步加载会短暂撑宽布局；
 * 1px 容差吸收亚像素取整误差，超过则说明移动端出现横向滚动条。
 */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(
    () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    { message: 'document should not overflow the viewport horizontally' },
  ).toBeLessThanOrEqual(1);
}

/**
 * 页面健康基线断言：标题含 Moment、body 非空、无水平溢出、零运行时错误。
 *
 * 作为每个 E2E 用例的最低验收门槛。runtimeErrors 必须来自同一 page 上
 * trackRuntimeErrors 的返回数组，二者配对使用，否则错误收集形同虚设。
 */
export async function expectHealthyDocument(page: Page, runtimeErrors: string[]): Promise<void> {
  await expect(page).toHaveTitle(/Moment/);
  await expect(page.locator('body')).not.toBeEmpty();
  await expectNoHorizontalOverflow(page);
  expect(runtimeErrors, 'page and console errors').toEqual([]);
}
