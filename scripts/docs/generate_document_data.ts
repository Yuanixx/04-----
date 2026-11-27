/**
 * @file generate_document_data.ts
 * @brief 文档数据生成脚本：驱动 document-pipeline 产出门户所需 JSON。
 * @description CLI 入口：读取 docs 源目录、执行管线并把产物写入 docs/00-网页资源 与 docs/site 数据位；输出统计摘要便于核对。
 */
/**
 * 生成旧版文档站数据文件（docs/00-网页资源/文档数据.js）。
 *
 * 本文件只做编排：解析逻辑全部委托给 document-pipeline.ts（共享模块），
 * 保证与 docs/site 的新数据管线解析语义一致。
 *
 * WHY: 解析逻辑集中一处后，旧站与 Next.js 站不会因各自维护解析代码
 * 而出现语义漂移（例如标题抽取、表格渲染、内链改写规则）。
 */
import fs from "node:fs";
import path from "node:path";
import {
  DATA_LIMITS,
  DataPipelineError,
  parseFlowDiagrams,
  parseMarkdownDocument,
  readStrict,
  walkFiles,
} from "./document-pipeline.ts";

const root = path.resolve(import.meta.dirname, "../..");
const docsRoot = path.join(root, "docs");
const output = path.join(docsRoot, "00-网页资源", "文档数据.js");
const archiveIndex = "99-历史归档/README.md";

function fail(message, cause) {
  if (cause instanceof Error)
    throw new Error(`${message}（${cause.message}）`, { cause });
  throw new Error(message);
}

function relativeDocPath(docsRootDir, file) {
  return path.relative(docsRootDir, file).replaceAll("\\", "/");
}

/* ============ 1. 收集 Markdown 文件（含数量/深度/名称上限） ============ */
const markdownFiles = walkFiles(docsRoot, 0).filter((file) =>
  file.endsWith(".md"),
);
if (markdownFiles.length > DATA_LIMITS.MAX_DOCUMENTS) {
  throw new Error(
    `文档数量超过上限 ${DATA_LIMITS.MAX_DOCUMENTS}：实际 ${markdownFiles.length} 个 .md 文件`,
  );
}

/* ============ 2. 抽取基础元数据（标题/分组，语义与旧版一致） ============ */
const documents = markdownFiles
  .filter((file) => {
    const relativePath = relativeDocPath(docsRoot, file);
    return (
      (!relativePath.startsWith("99-历史归档/") || relativePath === archiveIndex) &&
      !relativePath.startsWith("site/")
    );
  })
  .map((file) => {
    const content = readStrict(file, DATA_LIMITS.MAX_FILE_BYTES).replace(
      /^\uFEFF/,
      "",
    );
    const relativePath = relativeDocPath(docsRoot, file);
    const titleMatch = content.match(/^#\s+(.+)$/m);
    const titleRaw =
      titleMatch && typeof titleMatch[1] === "string"
        ? titleMatch[1].replace(/[*`]/g, "")
        : "";
    const title = titleRaw.trim() || path.basename(file, ".md");
    const group = relativePath.includes("/")
      ? relativePath.split("/")[0]
      : "00-总览";
    return { path: relativePath, title, group, content };
  })
  .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true }));

/* ============ 3. 渲染 HTML（内链改写需要全量路径集合） ============ */
const documentPaths = new Set(documents.map((document) => document.path));
for (const document of documents) {
  document.html = parseMarkdownDocument(
    document.content,
    document.path,
    documentPaths,
  );
}

/* `</` 转义防止文档内容提前闭合内联 script（语义等价，解析后不变） */
const generated = `/* 由 scripts/docs/generate_document_data.ts 生成，请勿手工编辑。 */\nwindow.MOMENT_DOCUMENTS = ${JSON.stringify(documents).replaceAll("</", "<\\/")};\n`;

/* ============ 4. 流程图数据（沿用 build-data.ts 的 href 解析语义） ============ */
const archDir = path.join(docsRoot, "02-系统架构");
const flowMap = parseFlowDiagrams(archDir, docsRoot);
const flowSource = JSON.stringify(flowMap).replaceAll("</", "<\\/");
const flowOutput = path.join(docsRoot, "00-网页资源", "流程图数据.js");
const flowGenerated = `/* 由 scripts/docs/generate_document_data.ts 从 02-系统架构/*流程图.json 生成，请勿手工编辑。 */\nwindow.FLOW_DIAGRAMS = ${flowSource};\n`;

/* ============ 5. 门户脚本（site.js 是构建产物，源码为 src/site.ts） ============ */
const portalDir = path.join(docsRoot, "00-网页资源");
const siteSource = path.join(portalDir, "src", "site.ts");
const siteOutput = path.join(portalDir, "site.js");
const siteGenerated = `// GENERATED from src/site.ts — do not edit. Regenerate via scripts/docs/generate_document_data.ts\n${readStrict(siteSource, DATA_LIMITS.MAX_FILE_BYTES)}`;

try {
  fs.mkdirSync(path.dirname(output), { recursive: true });
} catch (cause) {
  fail(`无法创建输出目录：${path.dirname(output)}`, cause);
}
try {
  fs.writeFileSync(output, generated, "utf8");
  fs.writeFileSync(flowOutput, flowGenerated, "utf8");
  fs.writeFileSync(siteOutput, siteGenerated, "utf8");
} catch (cause) {
  fail(`无法写入输出文件（${output} / ${flowOutput} / ${siteOutput}）`, cause);
}
console.log(
  `Generated 文档数据.js with ${documents.length} documents + 流程图数据.js with ${Object.keys(flowMap).length} flows + site.js from src/site.ts.`,
);
