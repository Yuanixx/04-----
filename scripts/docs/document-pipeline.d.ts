/**
 * @file document-pipeline.d.ts
 * @brief document-pipeline 模块的类型声明文件。
 * @description 为 JS 实现补充 TS 类型契约；仅声明导出形状不含运行时代码。
 */
/**
 * document-pipeline.ts（共享模块）的 TS 声明。
 *
 * WHY: tests/（TS + 严格 tsconfig）import 该 .ts 模块时需要静态类型；
 * 脚本运行时由 Node 直接加载 .ts，本文件不影响执行。声明只描述形状，
 * 运行时校验仍以模块内 JSDoc + 边界测试为准。
 */

export interface DocStats {
  ok: number;
  partial: number;
  none: number;
}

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

export interface DomainInfo {
  dir: string;
  name: string;
  desc: string;
  count: number;
}

export interface PipelineDocument {
  path: string;
  html: string;
  title: string;
  desc: string;
  searchText: string;
  stats: DocStats;
}

export interface DataLimits {
  MAX_FILE_BYTES: number;
  MAX_FLOW_BYTES: number;
  MAX_DOCUMENTS: number;
  MAX_TABLE_ROWS: number;
  MAX_TABLE_COLS: number;
  MAX_HEADINGS: number;
  MAX_NAME_LENGTH: number;
  MAX_WALK_DEPTH: number;
  MAX_FLOW_FILES: number;
  MAX_HREF_LENGTH: number;
  MAX_SYMBOL_COUNT: number;
  MAX_STATUS_SECTIONS: number;
  MAX_FLOW_NODES: number;
  MAX_FLOW_EDGES: number;
  MAX_GRID: number;
  MAX_SEARCH_TEXT: number;
}

export const DATA_LIMITS: Readonly<DataLimits>;

export class DataPipelineError extends Error {}

export function isRecord(value: unknown): boolean;

export function isNonEmptyString(value: unknown): boolean;

export function readStrict(filePath: string, maxBytes: number): string;

export function walkFiles(directory: string, depth: number): string[];

export function cleanText(value: unknown, maxLen: number): string;

export function clampInt(value: unknown, min: number, max: number): number;

export function toFiniteNumber(value: unknown, fallback: number): number;

export function parseMarkdownDocument(
  rawContent: string,
  docPath: string,
  documentPaths: Set<string>,
): string;

export function htmlToSearchText(html: string): string;

export function slugFor(docPath: string): string;

export function parseFlowJsonText(text: string, sourceName: string): FlowJson;

export function flowNoticeHref(raw: unknown): string;

export function parseFlowDiagrams(
  archDir: string,
  docsRoot: string,
): Record<string, FlowJson>;

export function parseStatusSections(
  content: string,
): Array<{ name: string } & DocStats>;

export function collectFacts(acceptanceContent: string | undefined): {
  ts: string;
  web: string;
  ml: string;
  specs: string;
};

export function extractDomains(
  documents: Array<{ path: string; content: string }>,
): DomainInfo[];
