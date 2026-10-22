/**
 * @file category-tabs.tsx
 * @brief 分类标签栏组件：横向滚动的类目切换。
 * @description 受控组件；选中项自动滚动到可视区，切换回调由父级处理。
 */
import { FEED_TABS } from "./feed-model";

/**
 * 首页信息流顶部的分类 Tab 切换控件（客户端组件）。
 *
 * 页面角色：CategoryFeed 内 sticky 吸顶的二级导航，位于搜索栏下方、瀑布流之上。
 *
 * 上游：FEED_TABS 静态配置（feed-model）；activeTab/onChange 由 CategoryFeed 受控传入。
 * 下游：onChange(key) 回调驱动 filterFeedNotes 客户端过滤与渐进加载窗口 reset。
 *
 * 关键设计决策：横向溢出用原生 overflow-x-auto 滚动而非分页箭头；
 * webkit 内核滚动条无法用工具类隐藏，需内联注入 ::-webkit-scrollbar 样式兜底。
 *
 * 特殊约束：sticky top-16 假定全局导航高度为 4rem；外层不得再包 overflow
 * 裁剪容器，否则吸顶失效。
 */
interface CategoryTabsProps {
  activeTab: string;
  onChange: (key: string) => void;
}

/**
 * 渲染受控分类 Tab 条。
 *
 * @param activeTab - 当前激活的分类 key；与 FEED_TABS 任一项都不匹配时全部呈非激活态。
 * @param onChange - 点击 Tab 的回调，参数为目标分类 key；父组件据此过滤信息流。
 * @returns 无滚动条的横向 Tab 条；激活项带底部指示条并以 aria-pressed 标记状态。
 */
export function CategoryTabs({ activeTab, onChange }: CategoryTabsProps) {
  return (
    // sticky 吸顶让分类切换始终可达；bg-white/95 + backdrop-blur 保证
    // 瀑布流内容从下方穿过时文字仍可读。
    <div className="sticky top-16 z-20 shrink-0 border-b border-border bg-white/95 backdrop-blur-lg">
      {/* data-tab-scroll 供内联样式定位；overflow-x-auto 承担横向滚动。 */}
      <div
        data-tab-scroll
        className="overflow-x-auto"
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
      >
        {/* Firefox/ms 用 CSS 属性隐藏滚动条，Chrome/Safari 只能靠
            ::-webkit-scrollbar 伪元素——工具类选择器无法表达，故内联注入。 */}
        <style>{`[data-tab-scroll]::-webkit-scrollbar { display: none; }`}</style>
        {/* min-w-max + flex-nowrap 强制单行不换行，溢出交给外层滚动。 */}
        <div className="flex min-w-max flex-nowrap gap-0 px-2 sm:px-4">
          {FEED_TABS.map((tab) => (
            <CategoryTab
              key={tab.key}
              tabKey={tab.key}
              label={tab.label}
              active={activeTab === tab.key}
              onChange={onChange}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 单个 Tab 按钮：受控激活态 + 底部指示条。
 * 用 aria-pressed 开关语义而非 tablist 角色——点击会即时替换下方列表内容，
 * 而非在既有面板间移动焦点。
 */
function CategoryTab({
  tabKey,
  label,
  active,
  onChange,
}: {
  tabKey: string;
  label: string;
  active: boolean;
  onChange: (key: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(tabKey)}
      aria-pressed={active}
      // px-4 py-3 保证移动端 ≥44px 触控热区；transition-colors 平滑激活色切换。
      className={`relative shrink-0 whitespace-nowrap px-4 py-3 text-sm font-medium transition-colors ${
        active ? "text-primary" : "text-text-secondary hover:text-text-primary"
      }`}
    >
      {label}
      {/* 指示条绝对定位于按钮底边、水平居中；w-6 短条比通栏下划线更贴近小红书视觉。 */}
      {active && (
        <span className="absolute bottom-0 left-1/2 h-0.5 w-6 -translate-x-1/2 rounded-full bg-primary" />
      )}
    </button>
  );
}
