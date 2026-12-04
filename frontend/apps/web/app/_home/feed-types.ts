/**
 * @file feed-types.ts
 * @brief 首页信息流共享类型：卡片与分页 props 声明。
 * @description 集中首页内部契约；与 services/feed 的 API 类型分层。
 */
/**
 * 首页信息流（_home）共享类型定义：卡片渲染模型、数据来源枚举与分页状态契约。
 *
 * 页面角色：纯类型层，被 feed-card / category-feed / use-feed-state /
 * use-progressive-feed 等同目录模块引用，不含任何运行时代码。
 *
 * 上游：FeedNote 由服务端 RSC 预取或 feed-model.mapFeedItems 归一化产生；
 * 下游：FeedState 是 use-feed-state 输出给 CategoryFeed 的唯一状态形状。
 *
 * 关键不变量：FeedNote 必须携带 imgW/imgH，瀑布流在封面图返回前即可锁定
 * 宽高比占位，从源头消除累积布局偏移（CLS）。
 *
 * 特殊约束：本文件禁止引入运行时依赖；新增字段须保持可选以向后兼容。
 */

/**
 * 首页卡片的最小渲染模型；尺寸在图片返回前稳定预留比例，避免 CLS。
 */
export interface FeedNote {
  /** 服务端笔记唯一标识，同时充当 React key 与精选图 Picsum seed 的输入。 */
  id: number;
  /** 标题文案，展示层最多两行截断。 */
  title: string;
  /** 所属分类名，作为 filterFeedNotes 的匹配键。 */
  category: string;
  /** 作者昵称；首字符用于生成头像占位色块。 */
  author: string;
  /** 点赞原始计数（未格式化），k/w 缩写由展示层负责。 */
  likes: number;
  /** 封面原始宽度（px），驱动 aspect-ratio 占位与 next/image 固有尺寸。 */
  imgW: number;
  /** 封面原始高度（px），与 imgW 共同锁定卡片宽高比防止 CLS。 */
  imgH: number;
  /**
   * 该卡片在推荐响应中的页内下标（0 起）；只有来自后端推荐的笔记才有值。
   * 曝光上报带这个位置，离线才能做位置偏差（position bias）校正。
   */
  position?: number;
  /**
   * 正式封面地址；null 表示后端尚未产出封面，
   * 渲染层回退到 Picsum 随机占位图（见 getSafeCoverSource）。
   */
  coverUrl?: string | null;
  /** 只有后端持久化笔记具有详情地址；静态预览不复用真实资源路由。 */
  href?: string;
}

/**
 * 信息流数据来源标记，驱动顶部状态条文案：
 * - preview：服务端注入的静态预览（首屏立即可见，请求未完成前的占位态）
 * - api：后端推荐接口正常返回
 * - mock：网络/会话失败后的热门内容兜底（UI 显示醒目降级提示）
 * - cold-start：新用户无个性化结果时的全站热门降级（UI 显示弱化说明）
 */
export type FeedSource = "preview" | "api" | "mock" | "cold-start";

/**
 * use-feed-state 输出的信息流状态机快照，CategoryFeed 据此渲染列表与哨兵。
 */
export interface FeedState {
  /** 当前已归一化的笔记列表（翻页时按 id 去重合并）。 */
  notes: FeedNote[];
  /**
   * 当前推荐会话 ID；null 表示会话尚未建立或已降级为本地预览。
   * 曝光上报必须带它，否则服务端无法把曝光归到同一次推荐快照上。
   */
  sessionId?: string | null;
  /** 数据来源标记，决定是否渲染降级提示。 */
  source: FeedSource;
  /** 首屏推荐请求进行中；与追加翻页分离以便差异化 UI 反馈。 */
  loading: boolean;
  /** 追加下一页请求进行中；由 loadingMoreRef 防并发重入。 */
  loadingMore: boolean;
  /** 后端是否还有下一页；false 时哨兵显示“没有更多了”。 */
  hasMore: boolean;
  /** 触发追加下一页；session/cursor 未就绪时为静默空操作。 */
  loadMore: () => Promise<void>;
}

/**
 * 分类 Tab 的 key/label 对；key 必须与 filterFeedNotes 的过滤键一致。
 */
export interface FeedTab {
  key: string;
  label: string;
}
