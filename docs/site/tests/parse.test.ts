/**
 * 数据管线边界测试（防御性规范：空输入/坏 JSON/超长/非法类型/边界值）。
 * 直接测共享模块 document-pipeline.ts 的纯解析函数与文件 IO 守卫。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  DATA_LIMITS,
  DataPipelineError,
  cleanText,
  clampInt,
  collectFacts,
  extractDomains,
  flowNoticeHref,
  htmlToSearchText,
  parseFlowDiagrams,
  parseFlowJsonText,
  parseMarkdownDocument,
  parseStatusSections,
  readStrict,
  slugFor,
  toFiniteNumber,
  walkFiles,
} from '../../../scripts/docs/document-pipeline.ts';

const EMPTY_PATHS = new Set<string>();

describe('cleanText / clampInt / toFiniteNumber', () => {
  it('清洗控制字符并压缩空白', () => {
    expect(cleanText('a\u0000b\u001fc\td', 100)).toBe('abcd');
  });

  it('null/undefined 回落为空串', () => {
    expect(cleanText(null, 10)).toBe('');
    expect(cleanText(undefined, 10)).toBe('');
  });

  it('超过长度截断并加省略号', () => {
    expect(cleanText('abcdef', 3)).toBe('abc…');
  });

  it('clampInt 处理 NaN/越界/小数', () => {
    expect(clampInt(Number.NaN, 0, 10)).toBe(0);
    expect(clampInt(99, 0, 10)).toBe(10);
    expect(clampInt(-5, 0, 10)).toBe(0);
    expect(clampInt(7.9, 0, 10)).toBe(7);
  });

  it('toFiniteNumber 处理 null/非法类型', () => {
    expect(toFiniteNumber(null, 3)).toBe(3);
    expect(toFiniteNumber('12', 3)).toBe(12);
    expect(toFiniteNumber('abc', 3)).toBe(3);
    expect(toFiniteNumber(Number.POSITIVE_INFINITY, 3)).toBe(3);
  });
});

describe('parseMarkdownDocument', () => {
  it('空内容不崩溃', () => {
    expect(parseMarkdownDocument('', 'a/b.md', EMPTY_PATHS)).toBe('');
  });

  it('渲染标题并生成锚点 id', () => {
    const html = parseMarkdownDocument('# 标题\n\n正文段落。', 'a/b.md', EMPTY_PATHS);
    expect(html).toContain('<h1 id="');
    expect(html).toContain('正文段落');
  });

  it('重复标题自动加序号保证锚点唯一', () => {
    const html = parseMarkdownDocument('# 标题\n\n## 会话\n\ntext\n\n## 会话\n\ntext', 'a/b.md', EMPTY_PATHS);
    const ids = [...html.matchAll(/<h2 id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('标题数量超过上限抛错', () => {
    const manyHeadings = Array.from({ length: DATA_LIMITS.MAX_HEADINGS + 1 }, (_, i) => `## 小节${i}`).join(
      '\n',
    );
    expect(() => parseMarkdownDocument(manyHeadings, 'a/b.md', EMPTY_PATHS)).toThrow(DataPipelineError);
  });

  it('表格行数超过上限抛错', () => {
    const header = '| a | b |\n| --- | --- |\n';
    const rows = Array.from({ length: DATA_LIMITS.MAX_TABLE_ROWS + 1 }, (_, i) => `| ${i} | ${i} |`).join(
      '\n',
    );
    expect(() => parseMarkdownDocument(header + rows, 'a/b.md', EMPTY_PATHS)).toThrow(DataPipelineError);
  });

  it('非法百分号编码的 href 不阻断渲染', () => {
    const html = parseMarkdownDocument('[链接](%E0%A4%A) 文本', 'a/b.md', EMPTY_PATHS);
    expect(html.length).toBeGreaterThan(0);
  });

  it('文档内链接改写为路由并保留 data-doc-link', () => {
    const paths = new Set(['01-项目手册/01-快速开始.md']);
    const html = parseMarkdownDocument(
      '[快速开始](../01-项目手册/01-快速开始.md)',
      '02-系统架构/README.md',
      paths,
    );
    expect(html).toContain('data-doc-link="01-项目手册/01-快速开始.md"');
  });
});

describe('parseFlowJsonText', () => {
  const validWorkflow = {
    schema_version: 1,
    diagram_type: 'workflow',
    meta: {
      title: '认证',
      subtitle: '注册 → 登录',
      notice: { link: { href: '../02-认证流程.md', label: '认证流程' } },
    },
    lanes: [{ id: 'client', label: '客户端' }],
    nodes: [{ id: 'a', label: '打开' }],
    edges: [{ from: 'a', to: 'b', variant: 'emphasis' }],
  };

  it('合法 workflow 通过', () => {
    expect(() => parseFlowJsonText(JSON.stringify(validWorkflow), 'test.json')).not.toThrow();
  });

  it('坏 JSON 抛错', () => {
    expect(() => parseFlowJsonText('{bad json', 'test.json')).toThrow(DataPipelineError);
  });

  it('非对象根抛错', () => {
    expect(() => parseFlowJsonText('42', 'test.json')).toThrow(DataPipelineError);
  });

  it('缺 meta.title 抛错', () => {
    const broken = { ...validWorkflow, meta: { subtitle: 'x' } };
    expect(() => parseFlowJsonText(JSON.stringify(broken), 'test.json')).toThrow(DataPipelineError);
  });

  it('非法 diagram_type 抛错', () => {
    const broken = { ...validWorkflow, diagram_type: 'flowchart' };
    expect(() => parseFlowJsonText(JSON.stringify(broken), 'test.json')).toThrow(DataPipelineError);
  });

  it('节点缺 id/label 抛错', () => {
    const broken = { ...validWorkflow, nodes: [{ label: '只有 label' }] };
    expect(() => parseFlowJsonText(JSON.stringify(broken), 'test.json')).toThrow(DataPipelineError);
  });

  it('节点数超过上限抛错', () => {
    const tooMany = {
      ...validWorkflow,
      nodes: Array.from({ length: DATA_LIMITS.MAX_FLOW_NODES + 1 }, (_, i) => ({
        id: `n${i}`,
        label: `节点${i}`,
      })),
    };
    expect(() => parseFlowJsonText(JSON.stringify(tooMany), 'test.json')).toThrow(DataPipelineError);
  });

  it('边数超过上限抛错', () => {
    const tooMany = {
      ...validWorkflow,
      edges: Array.from({ length: DATA_LIMITS.MAX_FLOW_EDGES + 1 }, (_, i) => ({
        from: `a${i}`,
        to: `b${i}`,
      })),
    };
    expect(() => parseFlowJsonText(JSON.stringify(tooMany), 'test.json')).toThrow(DataPipelineError);
  });
});

describe('flowNoticeHref', () => {
  it('提取合法 href', () => {
    const raw = { meta: { notice: { link: { href: '../02-认证流程.md', label: 'x' } } } };
    expect(flowNoticeHref(raw)).toBe('../02-认证流程.md');
  });

  it('缺失层返回空串', () => {
    expect(flowNoticeHref({})).toBe('');
    expect(flowNoticeHref(null)).toBe('');
    expect(flowNoticeHref({ meta: { notice: {} } })).toBe('');
    expect(flowNoticeHref({ meta: {} })).toBe('');
  });

  it('非字符串 href 返回空串', () => {
    expect(flowNoticeHref({ meta: { notice: { link: { href: 42 } } } })).toBe('');
  });
});

describe('parseStatusSections', () => {
  it('空内容返回空数组', () => {
    expect(parseStatusSections('')).toEqual([]);
  });

  it('统计编号小节的符号计数', () => {
    const content = [
      '# 状态',
      '',
      '## 1. 认证闭环（已完成）',
      '- [x] 注册 ✅',
      '- [ ] 登录 🔶',
      '## 2. 内容闭环',
      '- 未开始 ⬜ ⬜',
    ].join('\n');
    const sections = parseStatusSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0]).toEqual({ name: '认证闭环', ok: 1, partial: 1, none: 0 });
    expect(sections[1]).toEqual({ name: '内容闭环', ok: 0, partial: 0, none: 2 });
  });

  it('忽略非编号小节', () => {
    const content = ['# 状态', '## 背景说明', '- 一些文字', '## 1. 认证', '- ✅'].join('\n');
    const sections = parseStatusSections(content);
    expect(sections).toHaveLength(1);
  });
});

describe('collectFacts', () => {
  it('抽取验收矩阵数字（锚定数据最大日期行）', () => {
    const content = [
      '2026-07-27 Web 198 passed, 12 skipped',
      '2026-08-19 ML 73 passed, 6 skipped',
      '2026-08-20 Vitest 36 个 spec / 192 passed',
      '2026-08-20 Web 210 passed, 10 skipped',
      '2026-08-20 ML 80 passed, 5 skipped',
    ].join('\n');
    expect(collectFacts(content)).toEqual({
      ts: '192',
      web: '210 passed, 10 skipped',
      ml: '80 passed, 5 skipped',
      specs: '36',
    });
  });

  it('忽略非最大日期行的历史数字', () => {
    const content = [
      '2026-07-27 Web 198 passed, 12 skipped',
      '2026-08-19 ML 73 passed, 6 skipped',
      '2026-08-20 Vitest 36 个 spec / 192 passed',
    ].join('\n');
    expect(collectFacts(content)).toEqual({
      ts: '192',
      web: '198 passed, 12 skipped',
      ml: '73 passed, 6 skipped',
      specs: '36',
    });
  });

  it('最大日期行无 passed/skipped 对时回退默认值并告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const content = '2026-08-20 Vitest 36 个 spec / 192 passed';
      expect(collectFacts(content)).toEqual({
        ts: '192',
        web: '198 passed, 12 skipped',
        ml: '73 passed, 6 skipped',
        specs: '36',
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('空内容回退默认值', () => {
    expect(collectFacts('')).toEqual({
      ts: '157',
      web: '198 passed, 12 skipped',
      ml: '73 passed, 6 skipped',
      specs: '31',
    });
  });

  it('undefined 回退默认值', () => {
    expect(collectFacts(undefined)).toMatchObject({ ts: '157' });
  });
});

describe('extractDomains', () => {
  it('从设计规范目录提取业务域', () => {
    const docs = [
      { path: '04-设计规范/01-用户域/01-认证.md', content: '# 认证\n\n这是认证域描述。' },
      { path: '04-设计规范/01-用户域/02-资料.md', content: '# 资料' },
      { path: '04-设计规范/02-内容域/01-发布.md', content: '# 发布' },
      { path: '02-系统架构/01-系统总览.md', content: '# 总览' },
    ];
    const domains = extractDomains(docs);
    expect(domains).toHaveLength(2);
    expect(domains[0]).toMatchObject({ dir: '01-用户域', name: '用户域', count: 2 });
    expect(domains[0]?.desc).toContain('认证域描述');
  });

  it('无设计规范文档时返回空数组', () => {
    expect(extractDomains([{ path: 'a/b.md', content: 'x' }])).toEqual([]);
  });
});

describe('slugFor / htmlToSearchText', () => {
  it('路径转 slug（保留中文，由 Next 在导出时统一编码）', () => {
    expect(slugFor('01-项目手册/01-快速开始.md')).toBe('01-项目手册--01-快速开始');
  });

  it('html 转纯文本搜索串', () => {
    expect(htmlToSearchText('<p>你好 &amp; 世界</p><script>x</script>')).toContain('你好');
    expect(htmlToSearchText('<p>你好 &amp; 世界</p>')).toContain('&');
  });
});

describe('文件 IO 守卫（真实文件系统）', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-pipeline-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('walkFiles 跳过 node_modules/.git', () => {
    fs.mkdirSync(path.join(tempDir, 'a', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'a', '.git'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'a', 'ok.md'), 'x');
    fs.writeFileSync(path.join(tempDir, 'a', 'node_modules', 'dep.md'), 'x');
    fs.writeFileSync(path.join(tempDir, 'a', '.git', 'g.md'), 'x');
    const files = walkFiles(tempDir, 0);
    expect(files.map((f: string) => path.basename(f))).toEqual(['ok.md']);
  });

  it('readStrict 拒绝超过大小上限的文件', () => {
    const big = path.join(tempDir, 'big.md');
    fs.writeFileSync(big, 'a'.repeat(DATA_LIMITS.MAX_FILE_BYTES + 1));
    expect(() => readStrict(big, DATA_LIMITS.MAX_FILE_BYTES)).toThrow(DataPipelineError);
  });

  it('readStrict 对不存在文件抛错', () => {
    expect(() => readStrict(path.join(tempDir, 'nope.md'), 1000)).toThrow(DataPipelineError);
  });

  it('parseFlowDiagrams 对缺 href 的流程文件抛错', () => {
    const archDir = path.join(tempDir, 'arch');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(
      path.join(archDir, '01-x流程图.json'),
      JSON.stringify({ meta: { title: 'x', subtitle: 'y' }, nodes: [] }),
    );
    expect(() => parseFlowDiagrams(archDir, tempDir)).toThrow(DataPipelineError);
  });

  it('parseFlowDiagrams 正常解析并把 ../ 前缀解析为同目录文档', () => {
    const archDir = path.join(tempDir, '02-系统架构');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(
      path.join(archDir, '01-x流程图.json'),
      JSON.stringify({
        meta: { title: 'x', subtitle: 'y', notice: { link: { href: '../01-x.md', label: 'x' } } },
        diagram_type: 'workflow',
        nodes: [{ id: 'a', label: 'A' }],
      }),
    );
    const flowMap = parseFlowDiagrams(archDir, tempDir);
    expect(Object.keys(flowMap)).toEqual(['02-系统架构/01-x.md']);
  });
});
