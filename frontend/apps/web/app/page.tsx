/**
 * @file page.tsx
 * @brief 首页入口：分类流与精选推荐的组合。
 * @description 服务端预取首屏 Feed 后交给客户端渐进加载；匿名用户获得通用热门流。
 */
import { DEMO_CONTENT_ENABLED, HOME_MOCK_NOTES } from "@/lib/mock-notes";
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
        // 默认不带假数据：首屏为空骨架，等真实 Feed 接口返回后渲染。
        // 只有显式开启演示内容时才注入静态预览，避免假卡片混进真实链路。
        initialNotes={DEMO_CONTENT_ENABLED ? HOME_MOCK_NOTES : []}
        // 精选轮播依赖「至少一张卡片」的状态机，没有演示数据时整块不挂载，
        // 条件放在这里而不是组件内部，避免组件内出现条件 hook 调用。
        featured={DEMO_CONTENT_ENABLED ? <FeaturedRecommendations /> : null}
      />
      <RecommendationCapabilities />
      <MomentPlus />
      <MomentFooter />
    </>
  );
}
