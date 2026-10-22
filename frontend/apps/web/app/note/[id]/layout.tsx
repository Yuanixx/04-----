/**
 * @file layout.tsx
 * @brief 笔记详情路由布局：动态段 [id] 的元数据生成。
 * @description generateMetadata 按笔记标题产出 SEO 元信息；布局本身不取数，数据加载由 page 与 hooks 承担。
 */
import type { Metadata } from "next";
import { getAbsoluteSiteUrl } from "../../site-url";

// 当前正文仍由客户端 service 加载，首个 HTML 无法可靠区分真实资源与离线占位。
// 暂时禁止索引并保留 canonical；迁移到服务端数据后再解除 robots 边界。
const NOTE_TITLE = "笔记详情";
const NOTE_DESCRIPTION = "查看 Moment 社区中的笔记内容、作者信息与互动。";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  // 数字 id 原样保留，其他 segment 编码后再拼接，阻止非法字符破坏 canonical URL。
  const safeId = /^\d+$/.test(id) ? id : encodeURIComponent(id);
  const noteUrl = getAbsoluteSiteUrl(`/note/${safeId}`);

  return {
    title: NOTE_TITLE,
    description: NOTE_DESCRIPTION,
    robots: { index: false, follow: false },
    ...(noteUrl
      ? {
          alternates: { canonical: noteUrl },
          openGraph: {
            type: "article" as const,
            locale: "zh_CN",
            siteName: "Moment",
            title: NOTE_TITLE,
            description: NOTE_DESCRIPTION,
            url: noteUrl,
          },
        }
      : {}),
  };
}

export default function NoteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
