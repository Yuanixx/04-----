/**
 * @file layout.tsx
 * @brief 文档站根布局：全局样式、主题与阅读框架。
 * @description 挂载主题 Provider 与阅读器外壳；暗色模式类名挂在 html 上由 use-theme 切换。
 */
/**
 * 站点外壳：顶栏导航 + 主题初始化 + 快捷键 + 页脚。
 * 主题在 <head> 内联脚本先行设置（防止 FOUC），组件层不再重复。
 */
import type { Metadata, Viewport } from 'next';
import { KeyboardShortcuts } from '@/components/keyboard-shortcuts';
import { ProgressBar } from '@/components/progress-bar';
import { ThemeToggle } from '@/components/theme-toggle';
import { siteData } from '@/lib/site-data';
import '@/app/globals.css';

const THEME_BOOTSTRAP = `try{var t=localStorage.getItem('moment-docs-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t;}catch(e){}`;

// WHY: 文档数来自构建期 site-data.json（totals.documents），描述文案不重复维护数字。
const DOC_COUNT = siteData.totals.documents;

export const metadata: Metadata = {
  title: {
    default: 'Moment 知识中枢',
    template: '%s · Moment 知识中枢',
  },
  description: `Moment 内容社区与推荐系统知识中枢：默认主链、当前状态、领域清单、流程图谱与全部文档（${DOC_COUNT} 篇）。Markdown 是事实源。`,
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

const NAV_LINKS = [
  { href: '/#plate-path', label: '默认主链' },
  { href: '/#plate-status', label: '当前状态' },
  { href: '/#plate-domains', label: '领域清单' },
  { href: '/#plate-flows', label: '流程图谱' },
  { href: '/#plate-library', label: '全部文档' },
  { href: '/#plate-run', label: '开始运行' },
];

export default function RootLayout({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <html lang="zh-CN" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body>
        <ProgressBar />
        <header className="topbar">
          <div className="shell topbar-inner">
            <a className="brand" href="/">
              <span className="brand-mark" aria-hidden="true" />
              <span className="brand-name">
                Moment 知识中枢<small>DOCS</small>
              </span>
            </a>
            <nav className="topnav" aria-label="主导航">
              {NAV_LINKS.map((link) => (
                <a key={link.href} href={link.href}>
                  {link.label}
                </a>
              ))}
            </nav>
            <ThemeToggle />
          </div>
        </header>
        {children}
        <footer className="shell">
          <span>Moment 知识中枢 · TypeScript 7 + Next.js 构建 · 离线可开</span>
          <span>
            Markdown 是事实源，本页是日常导航 · 按 <kbd>/</kbd> 搜索，<kbd>[</kbd>
            <kbd>]</kbd> 翻页
          </span>
        </footer>
        <KeyboardShortcuts />
      </body>
    </html>
  );
}
