/**
 * @file types.ts
 * @brief 笔记详情页共享类型：视图模型与 props 类型声明。
 * @description 集中定义页面内部组件契约，避免各子组件重复声明导致漂移；与 API 层类型分离。
 */
/** 笔记详情页的视图类型：由 note-model 把后端 DTO 归一化为 UI 友好形状（camelCase、字符串时间）。 */
export interface NoteAuthor {
  id: number;
  name: string;
  avatar: string;
  bio: string;
  noteCount: number;
  followerCount: number;
}

export interface NoteImage {
  id: number;
  url: string;
  width: number;
  height: number;
  alt: string;
}

export interface NoteReply {
  id: number;
  author: { name: string; avatar: string };
  content: string;
  createdAt: string;
  likes: number;
}

export interface NoteComment {
  id: number;
  author: { name: string; avatar: string };
  content: string;
  createdAt: string;
  likes: number;
  replies: NoteReply[];
}

export interface NoteDetail {
  id: number;
  title: string;
  content: string;
  images: NoteImage[];
  author: NoteAuthor;
  status: "APPROVED" | "PENDING" | "REJECTED";
  tags: string[];
  createdAt: string;
  likeCount: number;
  commentCount: number;
  location?: string;
}

export interface RelatedNote {
  id: number;
  title: string;
  cover: string;
  author: { name: string; avatar: string };
  likeCount: number;
}

/** 详情页返回上一列表/发现页时携带的上下文：detailContext 供来源页恢复滚动与数据，fallbackHref 兜底直达链接。 */
export interface NoteNavigationContext {
  detailContext: string;
  fallbackHref: string;
}
