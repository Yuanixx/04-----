/**
 * @file favorite-folder.ts
 * @brief 收藏夹实体类型与 snake_case 行 → camelCase 实体的映射函数。
 * @description 定义 FavoriteFolder 结构（id/userId/name/description/isPublic/noteCount 等）及 toFavoriteFolder 转换；RETURNING 行经此映射为稳定 camelCase 实体，字段增删须同步列表 DTO。
 */
/**
 * 收藏夹领域模型文件，属于 favorite 模块的 domain 层。
 * 定义 favorite_folder 表对应的实体接口 FavoriteFolder（camelCase），以及
 * snake_case 查询行到实体的映射函数 toFavoriteFolder。
 * 被 FavoriteService（查询结果转实体后返回给控制器）消费；本层不含任何 IO 逻辑，
 * 只负责"数据库行 → 领域对象"的纯转换。
 */

/** 收藏夹实体（对应 favorite_folder 表，camelCase 映射）。 */
export interface FavoriteFolder {
  /** 收藏夹主键，对应 favorite_folder.id。 */
  id: number;
  /** 所属用户 ID；文件夹只归属创建者，其他用户不可见、不可改（服务层按 user_id 过滤）。 */
  userId: number;
  /** 收藏夹名称；同一用户内唯一，重名创建会被服务层以 409 拒绝。 */
  name: string;
  /** 收藏夹描述；可为空。 */
  description: string | null;
  /** 封面图 URL；当前业务没有设置入口，属于预留字段。 */
  coverUrl: string | null;
  /**
   * 夹内笔记数；列表接口用 LEFT JOIN user_favorite 的实时 COUNT 填充，
   * 单条查询场景可能缺省为 null。
   */
  noteCount: number | null;
  /** 是否公开；创建时未传则服务层落库 false。 */
  isPublic: boolean | null;
  /** 创建时间（pg timestamptz 映射为 Date）。 */
  createdAt: Date;
  /** 最后更新时间；updateFolder 成功后由 SQL 内 NOW() 刷新。 */
  updatedAt: Date;
}

/** 把时间值统一转为 Date：pg 正常返回 Date，字符串分支兜底手写 SQL 返回文本的情况。 */
function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/** 把 favorite_folder 查询行（snake_case）映射为实体；note_count 为空时按 null 处理。 */
export function toFavoriteFolder(row: Record<string, unknown>): FavoriteFolder {
  return {
    // 数值列统一经 Number 归一化，兼容驱动把 bigint/numeric 返回为 string 的情况。
    id: Number(row.id),
    userId: Number(row.user_id),
    name: String(row.name),
    // 可空文本列：null 必须保持 null，避免被 String() 变成字符串 "null" 污染响应。
    description: row.description != null ? String(row.description) : null,
    coverUrl: row.cover_url != null ? String(row.cover_url) : null,
    // note_count 来自 LEFT JOIN + COUNT 聚合（空夹为 0）；此处兜底缺键/NULL 按 null 处理。
    noteCount: row.note_count != null ? Number(row.note_count) : null,
    // pg 的 boolean 已是原生 boolean，Boolean() 仅作防御性归一化。
    isPublic: row.is_public != null ? Boolean(row.is_public) : null,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}
