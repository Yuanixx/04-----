/**
 * @file index.ts
 * @brief 服务层桶导出：集中 re-export 各域 API 函数。
 * @description 为调用方提供单一导入入口；保持各域文件独立便于按需摇树。
 */
/**
 * 服务层门面（barrel）：统一聚合各领域 service 的实例与类型导出。
 *
 * 分层角色：services 层唯一出口，页面与 hook 一律从 @/services 引入，
 * 不感知各 service 文件的内部路径。
 *
 * 上游：./api ./auth ./feed ./notes ./social ./search 各领域模块。
 * 下游：客户端组件与 hooks（如 use-feed-state 动态 import feedService）。
 *
 * 关键设计决策：运行时对象用值导出，纯类型强制 type 导出，
 * 避免 barrel 把无关运行时代码拖进客户端 bundle；页面主流路径走动态 import
 * 按需分包，本桶文件服务于类型引用与少数静态导入场景。
 *
 * 特殊约束：新增 service 必须在此同时登记值导出与类型导出，保持出口完整。
 */

export { api } from "./api";
export { authService } from "./auth";
export { feedService } from "./feed";
export { noteService } from "./notes";
export { socialService } from "./social";
export { searchService } from "./search";

// 类型一律 type 导出：零运行时开销，防止实现细节被意外打包。
export type { AuthResponse, UserProfile } from "./auth";
export type { FeedItem, FeedResponse, FeedSession } from "./feed";
export type { Note, CreateNoteRequest } from "./notes";
export type { Comment } from "./social";
export type { SearchResult } from "./search";
