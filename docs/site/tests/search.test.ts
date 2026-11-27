/**
 * 客户端搜索边界测试（交互边界轻量校验）。
 */
import { describe, expect, it } from 'vitest';
import { normalizeQuery, searchDocuments } from '../src/lib/search';
import type { DocData } from '../src/lib/types';

function makeDoc(path: string, title: string, searchText: string): DocData {
  return {
    path,
    slug: path.replace(/\.md$/, '').replaceAll('/', '--'),
    title,
    group: path.split('/')[0] ?? '',
    desc: '',
    html: '',
    searchText,
    stats: { ok: 0, partial: 0, none: 0 },
  };
}

const DOCS = [
  makeDoc('02-系统架构/04-Feed推荐流程.md', 'Feed 推荐流程', '七路召回 排序 重排 游标分页 会话快照'),
  makeDoc('01-项目手册/04-数据库迁移.md', '数据库迁移', 'V1-V4 迁移契约'),
  makeDoc('04-设计规范/05-推荐域/01-召回.md', '召回', '多路候选生成'),
];

describe('normalizeQuery', () => {
  it('去除首尾空白并小写', () => {
    expect(normalizeQuery('  召回  ')).toBe('召回');
  });

  it('超长查询截断到 200 字符', () => {
    expect(normalizeQuery('x'.repeat(500))).toHaveLength(200);
  });
});

describe('searchDocuments', () => {
  it('空查询返回空数组', () => {
    expect(searchDocuments(DOCS, '')).toEqual([]);
    expect(searchDocuments(DOCS, '   ')).toEqual([]);
  });

  it('命中标题优先于正文', () => {
    const matches = searchDocuments(DOCS, '召回');
    expect(matches.length).toBeGreaterThan(1);
    expect(matches[0]?.doc.title).toBe('召回');
  });

  it('命中路径', () => {
    const matches = searchDocuments(DOCS, '02-系统架构');
    expect(matches.some((m) => m.doc.path.startsWith('02-系统架构'))).toBe(true);
  });

  it('命中正文', () => {
    const matches = searchDocuments(DOCS, '游标分页');
    expect(matches).toHaveLength(1);
    expect(matches[0]?.doc.title).toBe('Feed 推荐流程');
  });

  it('无命中返回空数组', () => {
    expect(searchDocuments(DOCS, '不存在的关键词xyz')).toEqual([]);
  });

  it('结果数量不超过上限', () => {
    const manyDocs = Array.from({ length: 200 }, (_, i) => makeDoc(`g/f-${i}.md`, `文档${i}`, '共同关键词')),
      matches = searchDocuments(manyDocs, '共同关键词');
    expect(matches.length).toBeLessThanOrEqual(60);
  });
});
