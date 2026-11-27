/**
 * @file outline.tsx
 * @brief 正文大纲组件：标题层级的侧边导航。
 * @description 从渲染内容提取标题树；滚动监听高亮当前小节（IntersectionObserver）。
 */
'use client';

/**
 * 阅读器页内目录（大纲）：滚动监听高亮当前小节。
 * 标题与锚点来自渲染后 DOM（h2/h3 的 id 由构建管线生成），
 * 滚动高亮用 IntersectionObserver，不支持时退化为纯链接列表。
 */
import { useEffect, useState } from 'react';

export function Outline({ contentSelector }: { contentSelector: string }): React.ReactElement {
  const [headings, setHeadings] = useState<Array<{ id: string; text: string; level: number }>>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    const content = document.querySelector(contentSelector);
    if (!content) return;
    const found = Array.from(content.querySelectorAll<HTMLElement>('h2, h3'))
      .filter((heading) => heading.id)
      .map((heading) => ({
        id: heading.id,
        text: heading.textContent ?? '',
        level: heading.tagName === 'H3' ? 3 : 2,
      }));
    setHeadings(found);
    if (found.length === 0) return;

    if (typeof IntersectionObserver === 'undefined') {
      setActiveId(found[0]?.id ?? null);
      return;
    }
    const byId = new Map(found.map((heading) => [heading.id, heading.id]));
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = (entry.target as HTMLElement).id;
          if (byId.has(id)) setActiveId(id);
        }
      },
      { rootMargin: '-10% 0px -75% 0px' },
    );
    const targets = Array.from(content.querySelectorAll<HTMLElement>('h2[id], h3[id]'));
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  }, [contentSelector]);

  if (headings.length === 0) return <aside className="reader-outline" aria-label="页内目录" />;

  return (
    <aside className="reader-outline" aria-label="页内目录">
      <strong className="ol-title">本页目录</strong>
      <nav>
        {headings.map((heading) => (
          <a
            key={heading.id}
            href={`#${heading.id}`}
            className={`${heading.level === 3 ? 'level-3' : ''}${heading.id === activeId ? ' active' : ''}`}
          >
            {heading.text}
          </a>
        ))}
      </nav>
      <div className="ol-meta">
        <div>内容与数字来自 Markdown 事实源</div>
        <div>决策可能随开发迭代变化</div>
      </div>
    </aside>
  );
}
