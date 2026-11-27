/**
 * @file document-pipeline.ts
 * @brief 文档管线核心：源文档解析→结构化→校验的处理流水线。
 * @description Node 原生直跑（Node 26 无需编译）；解析结果带 schema 校验，非法结构 fail-fast 并指明文件与字段。供 generate_document_data 复用。
 */
/**
 * 构建期文档数据管线（共享模块）。
 *
 * 数据源（docs/ 下 Markdown 与流程图 JSON）属于不可信外部世界：
 * 全部形状校验、资源上限与数值 clamp 只发生在这里（Boundary 一次校验），
 * 产出的对象进入可信区域后，上层（generate_document_data.ts /
 * docs/site build-data.ts）与 UI 直接消费，不再重复验证。
 *
 * WHY: generate_document_data.ts 与 docs/site 的数据管线必须解析同一份
 * 数据源且语义一致，所以解析逻辑集中在本模块，两处共用，防止语义漂移。
 */
import fs from "node:fs";
import path from "node:path";
import { micromark } from "micromark";

/* ============ 资源上限（集中定义，勿分散到各函数） ============ */
export const DATA_LIMITS = {
  MAX_FILE_BYTES: 4 * 1024 * 1024, // 单篇 MD 上限：解析无界文本会耗尽内存（安全限制）
  MAX_FLOW_BYTES: 8 * 1024 * 1024, // 单张流程图 JSON 上限
  MAX_DOCUMENTS: 512,
  MAX_TABLE_ROWS: 512, // 行数上限：防止非表格文本被误判为表格后失控
  MAX_TABLE_COLS: 64,
  MAX_HEADINGS: 4096,
  MAX_NAME_LENGTH: 255,
  MAX_WALK_DEPTH: 16, // 目录递归深度上限，防止循环目录导致无限递归
  MAX_FLOW_FILES: 64,
  MAX_HREF_LENGTH: 512, // href 上限：URL 过长会拖垮渲染与存储
  MAX_SYMBOL_COUNT: 10_000, // 单文档状态符号统计上限（计数到上限即停）
  MAX_STATUS_SECTIONS: 512,
  MAX_FLOW_NODES: 256, // 单图节点上限：网格尺寸 clamp 之外的数量护栏
  MAX_FLOW_EDGES: 512,
  MAX_GRID: 64, // 流程图网格行列 clamp（SVG 尺寸受控）
  MAX_SEARCH_TEXT: 2_000_000, // 搜索文本累计上限
} as const;

export class DataPipelineError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause instanceof Error ? { cause } : undefined);
    this.name = "DataPipelineError";
  }
}

/* ============ 流程图 JSON 形状（与 document-pipeline.d.ts 保持一致） ============ */
export interface FlowLink {
  href: string;
  label: string;
}

export interface FlowNotice {
  link?: FlowLink;
}

export interface FlowMeta {
  title: string;
  subtitle?: string;
  notice?: FlowNotice;
}

export interface FlowLane {
  id: string;
  label: string;
}

export interface FlowStage {
  label: string;
}

export interface FlowNode {
  id: string;
  label: string;
  lane?: string;
  col?: number;
  stage?: number;
  row?: number;
  kind?: string;
  x?: number;
  y?: number;
}

export interface FlowEdge {
  from: string;
  to: string;
  variant?: string;
}

export interface FlowJson {
  schema_version?: number;
  diagram_type: "workflow" | "dataflow";
  meta: FlowMeta;
  lanes?: FlowLane[];
  stages?: FlowStage[];
  nodes: FlowNode[];
  edges: FlowEdge[];
}

function fail(message: string, cause?: unknown): never {
  throw new DataPipelineError(message, cause);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** 读取文本文件，先验大小后读，避免一次性读入超大文件。 */
export function readStrict(filePath: string, maxBytes: number): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (cause) {
    fail(`无法访问文件：${filePath}`, cause);
  }
  if (stat.size > maxBytes) {
    throw new DataPipelineError(
      `文件超过大小上限 ${maxBytes} 字节：${filePath}（实际 ${stat.size}）`,
    );
  }
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (cause) {
    fail(`无法读取文件：${filePath}`, cause);
  }
}

/**
 * 递归收集目录下全部文件路径。
 * node_modules 不参与文档解析：它属于依赖而非数据源，
 * 混入会导致文档数随依赖安装漂移（旧版 64 篇含 3 篇依赖包 README）。
 */
export function walkFiles(directory: string, depth: number): string[] {
  if (depth > DATA_LIMITS.MAX_WALK_DEPTH) {
    throw new DataPipelineError(
      `目录深度超过上限 ${DATA_LIMITS.MAX_WALK_DEPTH}：${directory}`,
    );
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (cause) {
    fail(`无法读取目录：${directory}`, cause);
  }
  const out: string[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name.length > DATA_LIMITS.MAX_NAME_LENGTH
    ) {
      throw new DataPipelineError(`非法文件名（长度越界）：${directory}`);
    }
    if (name === "." || name === "..") continue;
    if (
      name === "node_modules" ||
      name === ".git" ||
      name === "dist" ||
      name === ".next"
    )
      continue;
    const full = path.join(directory, name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, depth + 1));
    } else {
      out.push(full);
    }
  }
  return out;
}

/** 外部文本一律清洗：去控制字符、压缩空白、限长。 */
export function cleanText(value: unknown, maxLen: number): string {
  if (value == null) return "";
  const cleaned = String(value)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function clampInt(value: unknown, min: number, max: number): number {
  if (!Number.isFinite(Number(value))) return min;
  return Math.min(max, Math.max(min, Math.trunc(Number(value))));
}

export function toFiniteNumber(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Markdown 表格 → HTML 表格，行/列数受上限约束。 */
function renderTables(markdown: string): string {
  const lines = markdown.split("\n");
  const output: string[] = [];
  let fenced = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== "string") continue;
    if (/^\s*```/.test(line)) fenced = !fenced;
    const separator = lines[index + 1] || "";
    const isTable =
      !fenced &&
      line.includes("|") &&
      /^\s*\|?\s*:?-{3,}/.test(separator) &&
      separator.includes("|");
    if (!isTable) {
      output.push(line);
      continue;
    }

    const splitRow = (row: string): string[] =>
      row
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((cell) => cell.trim());
    const headers = splitRow(line).slice(0, DATA_LIMITS.MAX_TABLE_COLS);
    const rows: string[][] = [];
    index += 2;
    while (index < lines.length) {
      const rowLine = lines[index];
      if (
        typeof rowLine !== "string" ||
        !rowLine.includes("|") ||
        !rowLine.trim()
      ) {
        break;
      }
      if (rows.length >= DATA_LIMITS.MAX_TABLE_ROWS) {
        throw new DataPipelineError(
          `Markdown 表格行数超过上限 ${DATA_LIMITS.MAX_TABLE_ROWS}，疑似非表格文本被误判为表格`,
        );
      }
      rows.push(splitRow(rowLine).slice(0, DATA_LIMITS.MAX_TABLE_COLS));
      index += 1;
    }
    index -= 1;

    const renderCell = (cell: string): string =>
      micromark(cell, { allowDangerousHtml: false }).replace(
        /^<p>|<\/p>\n?$/g,
        "",
      );
    output.push('<div class="table-scroll"><table><thead><tr>');
    output.push(headers.map((cell) => `<th>${renderCell(cell)}</th>`).join(""));
    output.push("</tr></thead><tbody>");
    for (const row of rows) {
      output.push("<tr>");
      output.push(
        headers
          .map((_, cellIndex) => `<td>${renderCell(row[cellIndex] || "")}</td>`)
          .join(""),
      );
      output.push("</tr>");
    }
    output.push("</tbody></table></div>");
  }

  return output.join("\n");
}

/** 标题 slug 化：同一文档内重复标题自动加序号，保证锚点唯一。 */
function slugify(value: string, used: Map<string, number>): string {
  const base =
    value
      .trim()
      .toLocaleLowerCase("zh-CN")
      .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
      .replace(/^-|-$/g, "") || "section";
  const count = used.get(base) || 0;
  used.set(base, count + 1);
  return count ? `${base}-${count + 1}` : base;
}

/** 文档内链接改写：相对路径解析为站点路由，保留 data-doc-link 供 QA 定位。 */
function rewriteDocLinks(
  html: string,
  docPath: string,
  documentPaths: Set<string>,
): string {
  return html.replace(
    /(<a\s+href=")([^"]+)(")/g,
    (match: string, open: string, href: string, close: string) => {
      if (
        !href ||
        href.startsWith("#") ||
        /^[a-z][a-z0-9+.-]*:/i.test(href) ||
        href.startsWith("/")
      )
        return match;
      let decoded = href;
      try {
        decoded = decodeURIComponent(href);
      } catch {
        // WHY: 非法百分号编码的 href 按原样保留，不阻断整篇文档渲染
        decoded = href;
      }
      const [target, anchor = ""] = decoded.split("#", 2);
      let resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(docPath), target ?? ""),
      );
      if (resolved.endsWith("/")) resolved += "README.md";
      if (documentPaths.has(resolved)) {
        const route = `#文档=${encodeURIComponent(resolved)}${anchor ? `&标题=${encodeURIComponent(anchor)}` : ""}`;
        return `${open}${escapeHtml(route)}${close} data-doc-link="${escapeHtml(resolved)}"${
          anchor ? ` data-doc-anchor="${escapeHtml(anchor)}"` : ""
        }`;
      }
      return `${open}${escapeHtml(encodeURI(resolved).replaceAll("%2F", "/"))}${close}`;
    },
  );
}

/**
 * 解析单篇 Markdown 文档 → 渲染后 HTML（纯逻辑，可脱离文件系统测试）。
 * 语义与旧版 generate_document_data.ts 一致：h1 为标题、表格渲染、
 * 标题锚点、内链改写。
 */
export function parseMarkdownDocument(
  rawContent: string,
  docPath: string,
  documentPaths: Set<string>,
): string {
  const content = rawContent.replace(/^\uFEFF/, "");
  let html = micromark(renderTables(content), { allowDangerousHtml: true });
  const usedSlugs = new Map<string, number>();
  let headingCount = 0;
  html = html.replace(/<h([1-4])>([\s\S]*?)<\/h\1>/g, (match, level, body) => {
    headingCount += 1;
    if (headingCount > DATA_LIMITS.MAX_HEADINGS) {
      throw new DataPipelineError(
        `文档标题数量超过上限 ${DATA_LIMITS.MAX_HEADINGS}：${docPath}`,
      );
    }
    const plain = body
      .replace(/<[^>]+>/g, "")
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">");
    return `<h${level} id="${slugify(plain, usedSlugs)}">${body}</h${level}>`;
  });
  html = rewriteDocLinks(html, docPath, documentPaths);
  html = html.replace(
    /(<img\s+[^>]*src=")([^"]+)(")/g,
    (match: string, open: string, src: string, close: string) => {
      if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("/"))
        return match;
      let decoded = src;
      try {
        decoded = decodeURIComponent(src);
      } catch {
        decoded = src;
      }
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(docPath), decoded),
      );
      return `${open}${escapeHtml(encodeURI(resolved).replaceAll("%2F", "/"))}${close}`;
    },
  );
  return html;
}

/** HTML → 纯文本（客户端全文搜索索引用），累计长度有上限。 */
export function htmlToSearchText(html: string): string {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > DATA_LIMITS.MAX_SEARCH_TEXT) {
    text = text.slice(0, DATA_LIMITS.MAX_SEARCH_TEXT);
  }
  return text;
}

/** 文档路径 → URL slug：去 .md、/ → --，保证可在文件系统路由中使用。 */
export function slugFor(docPath: string): string {
  return docPath.replace(/\.md$/, "").replaceAll("/", "--");
}

/**
 * 流程图 JSON 形状校验（unknown → 可信对象）。
 * 只校验渲染必需字段，未知字段原样保留。
 */
export function parseFlowJsonText(text: string, sourceName: string): FlowJson {
  let raw: unknown;
  try {
    // 编辑器可能写入 UTF-8 BOM，JSON.parse 不接受；与 Markdown 路径一致先剥离。
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (cause) {
    fail(`JSON 解析失败：${sourceName}`, cause);
  }
  if (!isRecord(raw)) fail(`流程图不是对象：${sourceName}`);
  const meta = raw.meta;
  if (
    !isRecord(meta) ||
    !isNonEmptyString(meta.title) ||
    typeof meta.subtitle !== "string"
  ) {
    fail(`流程图缺少合法 meta.title/meta.subtitle：${sourceName}`);
  }
  const diagramType = raw.diagram_type;
  if (diagramType !== "workflow" && diagramType !== "dataflow") {
    fail(`流程图 diagram_type 非法：${sourceName}`);
  }
  if (!Array.isArray(raw.nodes)) fail(`流程图缺少 nodes 数组：${sourceName}`);
  if (raw.nodes.length > DATA_LIMITS.MAX_FLOW_NODES) {
    fail(`流程图节点数超过上限 ${DATA_LIMITS.MAX_FLOW_NODES}：${sourceName}`);
  }
  for (const node of raw.nodes) {
    if (
      !isRecord(node) ||
      !isNonEmptyString(node.id) ||
      !isNonEmptyString(node.label)
    ) {
      fail(`流程图节点缺少 id/label：${sourceName}`);
    }
  }
  const edges = raw.edges;
  const flows = raw.flows;
  const edgeCount = Array.isArray(edges) ? edges.length : 0;
  const flowCount = Array.isArray(flows) ? flows.length : 0;
  if (
    edgeCount > DATA_LIMITS.MAX_FLOW_EDGES ||
    flowCount > DATA_LIMITS.MAX_FLOW_EDGES
  ) {
    fail(`流程图边数超过上限 ${DATA_LIMITS.MAX_FLOW_EDGES}：${sourceName}`);
  }
  return raw as unknown as FlowJson;
}

/** 提取流程图 JSON 的 meta.notice.link.href（逐层守卫，非法返回空串）。 */
export function flowNoticeHref(raw: unknown): string {
  if (!isRecord(raw)) return "";
  const meta = raw.meta;
  if (!isRecord(meta)) return "";
  const notice = meta.notice;
  if (!isRecord(notice)) return "";
  const link = notice.link;
  if (!isRecord(link)) return "";
  return typeof link.href === "string" ? link.href : "";
}

/**
 * 扫描流程图目录：每个 *流程图.json → { 文档路径: flowJson }。
 * href 解析语义：'../xx.md' 表示与 02-系统架构/ 同级的 docs 文档。
 */
export function parseFlowDiagrams(
  archDir: string,
  docsRoot: string,
): Record<string, FlowJson> {
  let archEntries: string[];
  try {
    archEntries = fs.readdirSync(archDir);
  } catch (cause) {
    fail(`无法读取流程图目录：${archDir}`, cause);
  }
  const flowFiles = archEntries.filter(
    (f) => typeof f === "string" && f.endsWith("流程图.json"),
  );
  if (flowFiles.length > DATA_LIMITS.MAX_FLOW_FILES) {
    throw new DataPipelineError(
      `流程图文件数量超过上限 ${DATA_LIMITS.MAX_FLOW_FILES}：实际 ${flowFiles.length}`,
    );
  }
  const jsonDir = path.relative(docsRoot, archDir).split(path.sep).join("/");
  const flowMap: Record<string, FlowJson> = {};
  for (const file of flowFiles) {
    const json = parseFlowJsonText(
      readStrict(path.join(archDir, file), DATA_LIMITS.MAX_FLOW_BYTES),
      file,
    );
    const href = flowNoticeHref(json);
    if (
      href.length === 0 ||
      href.length > DATA_LIMITS.MAX_HREF_LENGTH ||
      href.includes("\0")
    ) {
      throw new DataPipelineError(
        `流程图文件缺少合法 meta.notice.link.href：${file}`,
      );
    }
    const docPath = href.startsWith("../")
      ? `${jsonDir}/${href.replace(/^\.\.\//, "")}`
      : href;
    flowMap[docPath] = json;
  }
  return flowMap;
}

/** 解析「实现状态」文档中的 ✅/🔶/⬜ 计数（编号 ## 小节逐段统计）。 */
export function parseStatusSections(
  content: string,
): Array<{ name: string; ok: number; partial: number; none: number }> {
  if (typeof content !== "string" || content.length === 0) return [];
  const heads: Array<{ idx: number; name: string }> = [];
  const re = /^##\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m.index < 0 || !isNonEmptyString(m[1])) continue;
    heads.push({ idx: m.index + m[0].length, name: m[1].trim() });
    if (heads.length >= DATA_LIMITS.MAX_STATUS_SECTIONS) break;
  }
  const out: Array<{
    name: string;
    ok: number;
    partial: number;
    none: number;
  }> = [];
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i];
    if (!head) continue;
    const end =
      i + 1 < heads.length ? (heads[i + 1]?.idx ?? 0) - 4 : content.length;
    const body = end > head.idx ? content.slice(head.idx, end) : "";
    const name = head.name.replace(/\s*[（(].*?[)）]\s*$/, "");
    if (!/^\d+\./.test(name)) continue;
    const clean = name.replace(/^\d+\.\s*/, "");
    if (!isNonEmptyString(clean)) continue;
    out.push({
      name: clean,
      ok: countSymbol(body, "✅"),
      partial: countSymbol(body, "🔶"),
      none: countSymbol(body, "⬜"),
    });
  }
  return out;
}

function countSymbol(text: string, symbol: string): number {
  let n = 0;
  let i = text.indexOf(symbol);
  while (i >= 0) {
    n += 1;
    if (n >= DATA_LIMITS.MAX_SYMBOL_COUNT) break;
    i = text.indexOf(symbol, i + 1);
  }
  return n;
}

/**
 * 从验收矩阵抽取测试通过数字。
 * 抽取失败回退到默认值——验收矩阵缺失不应阻断文档站构建（渐进降级），
 * 但回退会打印 WARNING，避免静默输出过期数字。
 */
export function collectFacts(acceptanceContent: string | undefined): {
  ts: string;
  web: string;
  ml: string;
  specs: string;
} {
  const defaults = {
    ts: "157",
    web: "198 passed, 12 skipped",
    ml: "73 passed, 6 skipped",
    specs: "31",
  };
  const content =
    typeof acceptanceContent === "string" ? acceptanceContent : "";
  // 锚定数据自身日期范围：取验收矩阵中的最大日期，只从该日期所在行抽取证据，
  // 避免文档顺序变化或历史行（如 "84 passed, 4 skipped"）污染最新事实。
  const dates = [...content.matchAll(/(20\d{2}-\d{2}-\d{2})/g)].map(
    (m) => m[1] ?? "",
  );
  const maxDate = dates.length > 0 ? (dates.sort().at(-1) ?? null) : null;
  const anchored = maxDate
    ? content
        .split("\n")
        .filter((line) => line.includes(maxDate))
        .join("\n")
    : "";
  const pairs: Array<[string, string]> = [];
  const re1 = /`?(\d+)\s+passed,\s*(\d+)\s+skipped`?/g;
  let m: RegExpExecArray | null;
  while ((m = re1.exec(anchored)) !== null) {
    if (isNonEmptyString(m[1]) && isNonEmptyString(m[2]) && pairs.length < 16) {
      pairs.push([m[1], m[2]]);
    }
  }
  // 动态匹配 spec 数量与通过数，验收矩阵更新后无需同步本文件。
  const tsMatch = anchored.match(
    /Vitest\s+(\d+)\s+个\s+spec\s*\/\s*`?(\d+)\s+passed/,
  );
  const tsSpecs = tsMatch && /^\d+$/.test(tsMatch[1] ?? "") ? tsMatch[1] : null;
  const tsPassed =
    tsMatch && /^\d+$/.test(tsMatch[2] ?? "") ? tsMatch[2] : null;
  const result = {
    ts: tsPassed ?? defaults.ts,
    web:
      pairs.length > 0
        ? `${pairs[0]?.[0]} passed, ${pairs[0]?.[1]} skipped`
        : defaults.web,
    ml:
      pairs.length > 1
        ? `${pairs[1]?.[0]} passed, ${pairs[1]?.[1]} skipped`
        : defaults.ml,
    specs: tsSpecs ?? defaults.specs,
  };
  if (!tsMatch) {
    console.warn(
      `[document-pipeline] collectFacts: 验收矩阵未匹配到 "Vitest N 个 spec / M passed"，` +
        `使用回退默认值 ts=${result.ts} specs=${result.specs}；请更新 03-验收矩阵.md 的测试数字。`,
    );
  }
  if (pairs.length === 0) {
    console.warn(
      `[document-pipeline] collectFacts: 最大日期 ${maxDate ?? "（无日期）"} 所在行未匹配到 "N passed, M skipped"，` +
        `使用回退默认值 web=${result.web} ml=${result.ml}；请更新 03-验收矩阵.md 的测试数字。`,
    );
  }
  return result;
}

/** 从 04-设计规范/ 目录结构提取业务域清单（数据驱动，无硬编码结论）。 */
export function extractDomains(
  documents: Array<{ path: string; content: string }>,
): Array<{
  dir: string;
  name: string;
  desc: string;
  count: number;
  firstDoc: string;
}> {
  const byDir = new Map<string, Array<{ path: string; content: string }>>();
  for (const doc of documents) {
    const m = doc.path.match(/^04-设计规范\/(\d{2}-[^/]+)\//);
    if (!m || !m[1]) continue;
    const bucket = byDir.get(m[1]);
    if (bucket) bucket.push(doc);
    else byDir.set(m[1], [doc]);
  }
  const out: Array<{
    dir: string;
    name: string;
    desc: string;
    count: number;
    firstDoc: string;
  }> = [];
  for (const [dir, list] of byDir) {
    const sorted = [...list].sort((a, b) =>
      a.path.localeCompare(b.path, "zh-CN", { numeric: true }),
    );
    const first = sorted[0];
    if (!first) continue;
    const cleanName = dir.replace(/^\d{2}-/, "");
    const desc = firstLineOf(first.content);
    out.push({
      dir,
      name: cleanName,
      count: list.length,
      desc,
      firstDoc: first.path,
    });
  }
  return out.sort((a, b) =>
    a.dir.localeCompare(b.dir, "zh-CN", { numeric: true }),
  );
}

/** 取文档正文第一段（h1 之后首个非空行），限长。 */
function firstLineOf(content: string): string {
  const line = content
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#"));
  return cleanText(line ?? "", 80);
}
