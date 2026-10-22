/**
 * @file layout.tsx
 * @brief 个人主页路由布局：动态段 [id] 的元数据生成。
 * @description 按用户昵称产出 SEO 元信息；布局不取数，数据由 page 与 use-profile-data 提供。
 */
import type { Metadata } from "next";
import { getAbsoluteSiteUrl } from "../../site-url";

// 动态资料仍由客户端加载，首个 HTML 无法可靠区分真实用户、错误页与加载骨架。
// 暂时禁止索引并保留 canonical；迁移到服务端数据后再解除 robots 边界。
const PROFILE_TITLE = "用户主页";
const PROFILE_DESCRIPTION = "查看 Moment 创作者主页与公开笔记。";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const safeId = /^\d+$/.test(id) ? id : encodeURIComponent(id);
  const profileUrl = getAbsoluteSiteUrl(`/profile/${safeId}`);

  return {
    title: PROFILE_TITLE,
    description: PROFILE_DESCRIPTION,
    robots: { index: false, follow: false },
    ...(profileUrl
      ? {
          alternates: { canonical: profileUrl },
          openGraph: {
            type: "profile" as const,
            locale: "zh_CN",
            siteName: "Moment",
            title: PROFILE_TITLE,
            description: PROFILE_DESCRIPTION,
            url: profileUrl,
          },
        }
      : {}),
  };
}

export default function ProfileLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
