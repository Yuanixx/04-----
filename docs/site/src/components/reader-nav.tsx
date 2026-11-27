/**
 * @file reader-nav.tsx
 * @brief 阅读器导航组件：上一章/下一章跳转。
 * @description 根据当前 slug 计算相邻章节；边界章节隐藏对应按钮。
 */
/**
 * 阅读器上一篇/下一篇（服务端渲染，静态链接）。
 */
import Link from 'next/link';
import { neighborsOf } from '@/lib/site-data';

export function ReaderNav({ docPath }: { docPath: string }): React.ReactElement {
  const { prev, next } = neighborsOf(docPath);
  return (
    <nav className="reader-nav" aria-label="文档翻页">
      {prev ? (
        <Link className="prev" href={`/docs/${prev.slug}`}>
          <small>← 上一篇</small>
          <span>{prev.title}</span>
        </Link>
      ) : (
        <span className="prev disabled">已是第一篇</span>
      )}
      {next ? (
        <Link className="next" href={`/docs/${next.slug}`}>
          <small>下一篇 →</small>
          <span>{next.title}</span>
        </Link>
      ) : (
        <span className="next disabled">已是最后一篇</span>
      )}
    </nav>
  );
}
