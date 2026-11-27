/**
 * @file build-data.ts
 * @brief 文档数据构建脚本：把源 Markdown/定义转换为站点静态产物 JSON。
 * @description Node 直跑脚本：解析源文档生成 chapters/flows/status 产物写入 data 目录；产物被 git 跟踪，页面仅消费产物保证渲染确定性。
 */
/**
 * docs/site 构建期数据管线：docs 数据源 → src/generated/site-data.json。
 *
 * 在 next build 之前运行（package.json prebuild）。所有解析、上限校验、
 * 数值 clamp 都发生在共享模块 document-pipeline.ts 中（Boundary 一次校验）；
 * 本脚本只做编排与「受控导航数据」的组装。
 *
 * WHY: UI 组件只消费本脚本产出的 site-data.json（可信类型），
 * 不在渲染层重复验证数据，也不在组件里硬编码任何事实数字。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_LIMITS,
  cleanText,
  collectFacts,
  extractDomains,
  htmlToSearchText,
  parseFlowDiagrams,
  parseMarkdownDocument,
  parseStatusSections,
  readStrict,
  slugFor,
  walkFiles,
} from '../../../scripts/docs/document-pipeline.ts';

const siteDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(siteDir, '..', '..');
const docsRoot = path.join(repoRoot, 'docs');
const outputFile = path.join(siteDir, 'src', 'generated', 'site-data.json');

/* ============ 受控导航数据（人工维护；构建期校验引用的文档存在） ============ */

const GROUP_ORDER = ['00-总览', '01-项目手册', '02-系统架构', '04-设计规范', '05-调研资料'];

const GROUP_KIND = {
  '00-总览': '总览',
  '01-项目手册': '手册',
  '02-系统架构': '架构',
  '04-设计规范': '设计',
  '05-调研资料': '调研',
};

/** 7 步主链：阶段是人工整理的知识内容，docs 引用构建期校验存在性。 */
const PIPELINE = [
  {
    num: '01',
    name: '内容 / 用户 / 真实交互',
    tag: '输入层',
    sub: 'Note · User · 点赞 / 评论 / 关注',
    desc: '系统只消费真实发生的事实：笔记与用户数据，以及点赞、评论、关注等交互事件。内容在审核通过且公开之前不会进入任何推荐池。',
    docs: ['02-系统架构/03-笔记发布流程.md', '02-系统架构/05-社交流程.md'],
  },
  {
    num: '02',
    name: '统一数据契约与可见性',
    tag: '契约层',
    sub: 'canonical 交互 · APPROVED + PUBLIC',
    desc: '交互落成固定 schema，空 ID、未来泄漏会被拒绝；可见性规则在召回、重排与返回前反复执行，防止内容泄露。',
    docs: ['02-系统架构/01-系统总览.md', '04-设计规范/02-内容域/01-发布.md'],
  },
  {
    num: '03',
    name: '多路候选生成（召回）',
    tag: '召回层',
    sub: 'hot · vector · follow · new_note · tag · itemcf · explore',
    desc: '七路并行召回，min-max 归一化、运行时权重、按 noteId 去重，合并后最多 3,000 条；单路失败可降级，不伪造随机分数。',
    docs: ['04-设计规范/05-推荐域/01-召回.md', '02-系统架构/04-Feed推荐流程.md'],
  },
  {
    num: '04',
    name: '粗排 → 精排 → 业务重排',
    tag: '排序层',
    sub: '50D XGBoost → 500D DCN-V2 → MMR / 疲劳 / pin',
    desc: '50 维粗排保留 Top 500；500 维精排输出六目标分数并几何融合；MMR 多样性、同作者/类目限制与运营 pin 完成最终排序。',
    docs: ['04-设计规范/05-推荐域/02-排序.md', '04-设计规范/05-推荐域/03-重排.md'],
  },
  {
    num: '05',
    name: '稳定 Feed 快照与 API 返回',
    tag: '出口层',
    sub: 'Session · Redis 快照 · 游标分页',
    desc: '首屏结果固化到 Redis 快照，分页按游标切片、顺序稳定；返回前再次读取 DB 剔除被拒绝、删除或改私密的内容。',
    docs: ['04-设计规范/04-Feed域/01-会话.md', '04-设计规范/04-Feed域/03-缓存.md'],
  },
  {
    num: '06',
    name: '真实曝光 / 点击 / 六目标反馈',
    tag: '反馈层',
    sub: 'eventId · session · position · 归因窗口',
    desc: '卡片进入可视区域才产生曝光事实，后续行为在归因窗口内关联到该曝光；同一 eventId 幂等落库，可安全重放。',
    docs: ['04-设计规范/04-Feed域/02-曝光.md', '01-项目手册/02-实现状态.md'],
  },
  {
    num: '07',
    name: '无泄漏训练 · 评估 · 模型发布',
    tag: '学习层',
    sub: 'PIT 样本 → shadow/canary → champion',
    desc: '样本只用曝光时点之前的特征；离线分群指标通过后 shadow → canary → 人工审批 → champion，制品与数据版本全程可追溯。',
    docs: ['02-系统架构/08-训练管道.md', '04-设计规范/09-机器学习域/02-模型训练.md'],
  },
];

/** 首页速览卡片：人工挑选的入口，路径构建期校验。 */
const QUICK_DOCS = [
  { path: '01-项目手册/01-快速开始.md', kind: '运行手册', title: '快速开始', desc: '第一次启动与常见故障。' },
  {
    path: '01-项目手册/02-实现状态.md',
    kind: '事实源',
    title: '实现状态',
    desc: '已完成 / 基线 / 未实现逐项核对。',
  },
  {
    path: '01-项目手册/03-验收矩阵.md',
    kind: '验收证据',
    title: '验收矩阵',
    desc: '全部命令、日期与结果快照。',
  },
  {
    path: '02-系统架构/01-系统总览.md',
    kind: '系统架构',
    title: '系统总览',
    desc: '当前架构与 8 个业务闭环。',
  },
  {
    path: '02-系统架构/04-Feed推荐流程.md',
    kind: '主链',
    title: '推荐流程',
    desc: '七路召回到游标分页的完整链路。',
  },
  {
    path: '02-系统架构/08-训练管道.md',
    kind: 'MLOps',
    title: '训练管道',
    desc: 'canonical 数据到模型发布。',
  },
  {
    path: '04-设计规范/README.md',
    kind: '目标设计',
    title: '设计规范',
    desc: '9 个业务域的目标设计，不代表已实现。',
  },
  {
    path: '01-项目手册/04-数据库迁移.md',
    kind: '数据库',
    title: '数据库迁移',
    desc: 'V1-V4 迁移契约与故障处理。',
  },
];

/* ============ 1. 文档收集（数量/深度/名称上限在共享模块内） ============ */
interface RawDocument {
  path: string;
  title: string;
  group: string;
  content: string;
  html: string;
}

const markdownFiles = walkFiles(docsRoot, 0).filter((file: string) => file.endsWith('.md'));
if (markdownFiles.length > DATA_LIMITS.MAX_DOCUMENTS) {
  throw new Error(`文档数量超过上限 ${DATA_LIMITS.MAX_DOCUMENTS}：实际 ${markdownFiles.length} 个 .md 文件`);
}

const documents: RawDocument[] = markdownFiles
  .filter((file: string) => {
    const relativePath = path.relative(docsRoot, file).replaceAll('\\', '/');
    // WHY: 99-历史归档 是留档目录；site/ 是本站工程文件（AGENTS.md 等由
    // next dev 等工具生成），两者都不是文档站内容，必须排除。
    return !relativePath.startsWith('99-历史归档/') && !relativePath.startsWith('site/');
  })
  .map((file: string) => {
    const relativePath = path.relative(docsRoot, file).replaceAll('\\', '/');
    const content = readStrict(file, DATA_LIMITS.MAX_FILE_BYTES).replace(/^\uFEFF/, '');
    const titleMatch = content.match(/^#\s+(.+)$/m);
    const titleRaw =
      titleMatch && typeof titleMatch[1] === 'string' ? titleMatch[1].replace(/[*`]/g, '') : '';
    const title = titleRaw.trim() || path.basename(file, '.md');
    const group = relativePath.includes('/') ? (relativePath.split('/')[0] ?? '00-总览') : '00-总览';
    return { path: relativePath, title, group, content, html: '' };
  })
  .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));

/* ============ 2. HTML 渲染 + 新站路由改写 ============ */
const documentPaths = new Set(documents.map((d) => d.path));
for (const document of documents) {
  document.html = parseMarkdownDocument(document.content, document.path, documentPaths);
}

/**
 * 旧站 hash 路由（#文档=...&标题=...）改写为 Next.js 文件路由（/docs/<slug>#anchor）。
 * 只影响 <a href>，data-doc-link 属性原样保留。
 */
function rewriteToNextRoutes(html: string): string {
  return html.replace(
    /href="#文档=([^"&]+)(?:&标题=([^"]+))?"/g,
    (match: string, encodedPath: string, encodedAnchor: string | undefined) => {
      const docPath = decodeURIComponent(encodedPath);
      const slug = slugFor(docPath);
      return `href="/docs/${slug}${encodedAnchor ? `#${encodedAnchor}` : ''}"`;
    },
  );
}

/* ============ 3. 全文搜索文本 + 状态符号统计 ============ */
const outDocuments = documents.map((document) => {
  const html = rewriteToNextRoutes(document.html);
  const sections = parseStatusSections(document.content);
  const docStats = { ok: 0, partial: 0, none: 0 };
  for (const section of sections) {
    docStats.ok += section.ok;
    docStats.partial += section.partial;
    docStats.none += section.none;
  }
  const firstLine = document.content
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('#'));
  return {
    path: document.path,
    slug: slugFor(document.path),
    title: document.title,
    group: document.group,
    desc: cleanText(firstLine ?? '', 90),
    html,
    searchText: htmlToSearchText(html),
    stats: docStats,
  };
});

/* slug 唯一性校验：路由冲突必须构建期失败，不能留到运行时 404 */
const slugSeen = new Map<string, string>();
for (const doc of outDocuments) {
  if (slugSeen.has(doc.slug)) {
    throw new Error(`slug 冲突：${slugSeen.get(doc.slug)} 与 ${doc.path} 都映射到 ${doc.slug}`);
  }
  slugSeen.set(doc.slug, doc.path);
}

/* ============ 4. 分组统计 ============ */
interface GroupInfo {
  key: string;
  name: string;
  kind: string;
  count: number;
}

const groups: GroupInfo[] = [];
for (const group of GROUP_ORDER) {
  const docsInGroup = outDocuments.filter((d) => d.group === group);
  if (docsInGroup.length === 0) continue;
  groups.push({
    key: group,
    name: group.replace(/^\d{2}-/, ''),
    kind: GROUP_KIND[group as keyof typeof GROUP_KIND] ?? '文档',
    count: docsInGroup.length,
  });
}
const restGroups = [...new Set(outDocuments.map((d) => d.group))]
  .filter((g) => !GROUP_ORDER.includes(g))
  .sort();
for (const group of restGroups) {
  const docsInGroup = outDocuments.filter((d) => d.group === group);
  groups.push({
    key: group,
    name: group.replace(/^\d{2}-/, ''),
    kind: '文档',
    count: docsInGroup.length,
  });
}

/* ============ 5. 流程图（href 解析语义与旧版 build-data.ts 一致） ============ */
const flowMap = parseFlowDiagrams(path.join(docsRoot, '02-系统架构'), docsRoot);
const flowOrder = Object.keys(flowMap).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
const flowLabels: Record<string, string> = {};
for (const [docPath, flow] of Object.entries(flowMap)) {
  const meta = flow?.meta;
  flowLabels[docPath] = typeof meta?.title === 'string' ? meta.title : (docPath.split('/').pop() ?? docPath);
}

/* ============ 6. 事实与状态（验收矩阵 / 实现状态 文档驱动） ============ */
const acceptance = documents.find((d) => d.path === '01-项目手册/03-验收矩阵.md');
const statusDoc = documents.find((d) => d.path === '01-项目手册/02-实现状态.md');
const facts = collectFacts(acceptance?.content);
const statusSections = statusDoc ? parseStatusSections(statusDoc.content) : [];
const statusTotals = { ok: 0, partial: 0, none: 0 };
for (const section of statusSections) {
  statusTotals.ok += section.ok;
  statusTotals.partial += section.partial;
  statusTotals.none += section.none;
}

/* ============ 7. 领域（从文件树提取，数据驱动） ============ */
const domains = extractDomains(documents);

/* ============ 8. 受控导航数据校验（引用的文档必须存在） ============ */
for (const stage of PIPELINE) {
  for (const docPath of stage.docs) {
    if (!documentPaths.has(docPath)) {
      throw new Error(`PIPELINE 引用了不存在的文档：${docPath}`);
    }
  }
}
for (const item of QUICK_DOCS) {
  if (!documentPaths.has(item.path)) {
    throw new Error(`QUICK_DOCS 引用了不存在的文档：${item.path}`);
  }
}

/* ============ 9. 组装输出 ============ */
const siteData = {
  schema: 2,
  documents: outDocuments,
  groups,
  domains,
  flows: flowMap,
  flowOrder,
  flowLabels,
  facts,
  pipeline: PIPELINE,
  quick: QUICK_DOCS,
  statusSections,
  statusTotals,
  totals: {
    documents: outDocuments.length,
    domains: domains.length,
    groups: groups.length,
  },
};

try {
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
} catch (cause) {
  throw new Error(`无法创建输出目录：${path.dirname(outputFile)}`, { cause });
}
try {
  fs.writeFileSync(outputFile, `${JSON.stringify(siteData)}\n`, 'utf8');
} catch (cause) {
  throw new Error(`无法写入输出文件：${outputFile}`, { cause });
}
console.log(
  `site-data.json: ${outDocuments.length} docs / ${groups.length} groups / ${domains.length} domains / ${flowOrder.length} flows`,
);
