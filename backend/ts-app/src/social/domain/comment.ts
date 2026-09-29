/**
 * @file comment.ts
 * @brief 评论实体类型与行映射函数。
 * @description 定义 CommentRow（noteId/userId/parentId/status/content）及映射；status=VISIBLE 才参与对外投影与计数。
 */
/**
 * 评论实体，对应 comment 表（Java Comment 实体的 TS 映射）。
 * parentId 指向直接父评论，rootId 指向整棵评论树的根节点；
 * status 有 VISIBLE 和 DELETED 两种，删除是软删除。
 */
export interface Comment {
  id: number;
  noteId: number;
  userId: number;
  content: string;
  parentId: number | null;
  rootId: number | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/** 插入评论所需的字段（id 与时间戳由数据库/仓库生成）。 */
export type NewComment = Omit<Comment, "id" | "createdAt" | "updatedAt">;
