/**
 * @file page.tsx
 * @brief 文档详情页：按 slug 渲染章节内容与导航。
 * @description generateStaticParams 枚举全部章节实现静态化；未知 slug 走 not-found。内容来自 build-data 产物，页面不直接读源文档。
 */
/**
 * 文档阅读页（动态路由 + 静态导出）。
 * generateStaticParams 列出全部 slug；未收录 slug 直接 404（dynamicParams=false）。
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { FlowDiagram } from '@/components/flow-diagram';
import { Outline } from '@/components/outline';
import { ReaderNav } from '@/components/reader-nav';
import { ReaderToc } from '@/components/reader-toc';
import { findDocBySlug, orderedDocs, siteData } from '@/lib/site-data';

export const dynamicParams = false;

export function generateStaticParams(): Array<{ slug: string }> {
  return siteData.documents.map((doc) => ({ slug: doc.slug }));
}

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  return params.then(({ slug }) => {
    const doc = findDocBySlug(safeSlug(slug));
    return { title: doc ? `${doc.title} · ${doc.group}` : '文档未找到' };
  });
}

/**
 * Next.js 导出时会把动态段参数 percent-encode 后传入（vercel/next.js#92192），
 * 页面内统一解码回原始 slug（中文）再查表。
 */
function safeSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}

export default async function DocPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<React.ReactElement> {
  const { slug: rawSlug } = await params;
  const slug = safeSlug(rawSlug);
  const doc = findDocBySlug(slug);
  if (!doc) notFound();

  const ordered = orderedDocs();
  const index = ordered.findIndex((item) => item.path === doc.path);
  const hasFlow = Boolean(siteData.flows[doc.path]);
  const flow = siteData.flows[doc.path];
  const statusChips = (
    <>
      {doc.stats.ok > 0 ? <span className="rm-ok">{doc.stats.ok} ✅</span> : null}
      {doc.stats.partial > 0 ? <span className="rm-partial">{doc.stats.partial} 🔶</span> : null}
      {doc.stats.none > 0 ? <span className="rm-none">{doc.stats.none} ⬜</span> : null}
    </>
  );

  return (
    <main className="reader-view">
      <aside className="reader-sidebar" aria-label="文档目录">
        <a className="reader-back" href="/">
          ← 返回首页
        </a>
        <ReaderToc activeSlug={doc.slug} searchInputId="reader-search" />
      </aside>

      <article className="reader-main">
        <div className="reader-path">{doc.path}</div>
        <div className="reader-meta">
          <span className="rm-chip">{doc.group}</span>
          <span className="rm-chip">{index >= 0 ? `${index + 1} / ${ordered.length}` : ''}</span>
          <span className="rm-chip">状态 {statusChips}</span>
        </div>

        {hasFlow && flow ? (
          <details className="reader-diagram" open>
            <summary>流程图</summary>
            {flow.meta.notice ? (
              <p className="flow-notice">
                <b>{flow.meta.notice.label}：</b>
                {flow.meta.notice.text}
                <a href={`/docs/${doc.slug}`}> → {flow.meta.notice.link.label}</a>
              </p>
            ) : null}
            <div className="flow-frame">
              <FlowDiagram flow={flow} idPrefix="reader" />
            </div>
          </details>
        ) : null}

        <div className="markdown-body" dangerouslySetInnerHTML={{ __html: doc.html }} />

        <ReaderNav docPath={doc.path} />
      </article>

      <Outline contentSelector=".markdown-body" />
    </main>
  );
}
