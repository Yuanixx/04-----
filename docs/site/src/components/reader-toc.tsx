/**
 * @file reader-toc.tsx
 * @brief 阅读器目录组件：全站章节树的可折叠导航。
 * @description 高亮当前章节并支持折叠分组；移动端以抽屉形态呈现。
 */
'use client';

/**
 * 阅读器侧栏目录树：搜索 + 分组文档列表 + 当前文档高亮。
 * 同一数据源（orderedDocs），与首页资料库共用 searchDocuments。
 */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { orderedDocs } from '@/lib/site-data';
import { searchDocuments } from '@/lib/search';

export function ReaderToc({
  activeSlug,
  searchInputId,
}: {
  activeSlug: string;
  searchInputId: string;
}): React.ReactElement {
  const [query, setQuery] = useState('');
  const ordered = useMemo(() => orderedDocs(), []);
  const matches = useMemo(() => searchDocuments(ordered, query), [ordered, query]);
  const filtered = query.trim() ? matches.map((match) => match.doc) : ordered;

  const grouped = useMemo(() => {
    const byGroup = new Map<string, typeof ordered>();
    for (const doc of filtered) {
      const bucket = byGroup.get(doc.group);
      if (bucket) bucket.push(doc);
      else byGroup.set(doc.group, [doc]);
    }
    return byGroup;
  }, [filtered]);

  return (
    <div className="reader-toc">
      <input
        id={searchInputId}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="搜索全部文档"
        autoComplete="off"
      />
      {grouped.size === 0 ? <p className="empty-tip">没有匹配的文档。</p> : null}
      {[...grouped.entries()].map(([group, docs]) => (
        <section className="reader-group" key={group}>
          <h2 className="reader-group-title">{group}</h2>
          {docs.map((doc) => (
            <Link
              className="reader-doc-link"
              key={doc.path}
              href={`/docs/${doc.slug}`}
              aria-current={doc.slug === activeSlug ? 'page' : undefined}
            >
              <i className="rgl-dot" aria-hidden="true" />
              {doc.title}
            </Link>
          ))}
        </section>
      ))}
    </div>
  );
}
