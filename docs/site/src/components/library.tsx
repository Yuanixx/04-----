/**
 * @file library.tsx
 * @brief 章节库组件：文档目录的分组列表。
 * @description 按分组渲染章节链接并标注完成度；数据来自 site-data 静态导入。
 */
'use client';

/**
 * 资料库：全文搜索 + 速览 + 分组文档列表。
 * 搜索只做客户端过滤（数据已随静态页面打包），无网络请求。
 */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { orderedDocs, siteData } from '@/lib/site-data';
import { searchDocuments } from '@/lib/search';
import type { DocData } from '@/lib/types';

export function Library({ searchInputId }: { searchInputId: string }): React.ReactElement {
  const [query, setQuery] = useState('');
  const ordered = useMemo(() => orderedDocs(), []);
  const matches = useMemo(() => searchDocuments(ordered, query), [ordered, query]);
  const filtered = query.trim() ? matches.map((match) => match.doc) : ordered;

  const grouped = useMemo(() => {
    const byGroup = new Map<string, DocData[]>();
    for (const doc of filtered) {
      const bucket = byGroup.get(doc.group);
      if (bucket) bucket.push(doc);
      else byGroup.set(doc.group, [doc]);
    }
    return byGroup;
  }, [filtered]);

  return (
    <div className="library">
      <div className="library-tools">
        <input
          id={searchInputId}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索全部文档：Feed、曝光、迁移、模型、认证、召回……"
          autoComplete="off"
        />
        <span className="library-count">
          {query.trim() ? `${matches.length} / ` : ''}
          {siteData.totals.documents} 篇文档
        </span>
      </div>

      {!query.trim() ? (
        <div className="quick-grid">
          {siteData.quick.map((item) => (
            <Link className="quick-card" key={item.path} href={`/docs/${slugOf(item.path)}`}>
              <span className="qc-kind">{item.kind}</span>
              <h3>{item.title}</h3>
              <p>{item.desc}</p>
              <code>{item.path}</code>
            </Link>
          ))}
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <p className="empty-tip">没有匹配的文档。试试「召回」「曝光」「迁移」或「serving」。</p>
      ) : (
        <div className="library-groups">
          {siteData.groups.map((group) => {
            const docsInGroup = grouped.get(group.key);
            if (!docsInGroup || docsInGroup.length === 0) return null;
            return (
              <section className="group-block" key={group.key}>
                <header className="group-block-head">
                  <b>{group.name}</b>
                  <span>{group.count} 篇</span>
                  <code>{group.key} /</code>
                </header>
                {docsInGroup.map((doc) => (
                  <Link className="doc-row" key={doc.path} href={`/docs/${doc.slug}`}>
                    <span className="dr-kind">{kindOf(doc)}</span>
                    <span className="dr-body">
                      <span className="dr-title">{doc.title}</span>
                      <span className="dr-desc">{doc.desc}</span>
                    </span>
                    <code className="dr-path">{doc.path}</code>
                  </Link>
                ))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function kindOf(doc: DocData): string {
  const group = siteData.groups.find((g) => g.key === doc.group);
  return group?.kind ?? '文档';
}

function slugOf(docPath: string): string {
  return docPath.replace(/\.md$/, '').replaceAll('/', '--');
}
