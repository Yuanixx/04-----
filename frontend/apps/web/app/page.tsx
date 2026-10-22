/**
 * @file page.tsx
 * @brief 首页入口：分类流与精选推荐的组合。
 * @description 服务端预取首屏 Feed 后交给客户端渐进加载；匿名用户获得通用热门流。
 */
import { HOME_MOCK_NOTES } from "@/lib/mock-notes";
import { CategoryFeed } from "./_home/category-feed";
import { FeaturedRecommendations } from "./featured-recommendations";
import { MomentFooter } from "./moment-footer";
import { MomentPlus } from "./moment-plus";
import { RecommendationCapabilities } from "./recommendation-capabilities";

/**
 * 首页 Server Component。
 *
 * 静态预览由服务端直接写入首个 HTML；只有推荐会话、分类和增量展示进入
 * CategoryFeed 的客户端边界，避免把后续产品叙事一并打进首页 hydration graph。
 */
export default function HomePage() {
  return (
    <>
      <h1 className="sr-only">Moment 发现美好生活</h1>
      <CategoryFeed
        initialNotes={HOME_MOCK_NOTES}
        featured={<FeaturedRecommendations />}
      />
      <RecommendationCapabilities />
      <MomentPlus />
      <MomentFooter />
    </>
  );
}
