/**
 * @file favorite-list-item.ts
 * @brief 收藏列表行 DTO：笔记快照 + favoritedAt 收藏时间。
 * @description 承载 /favorites 列表出参：标题、内容、可见性、审核状态、类目、坐标、创建/更新时间与收藏时间。SQL JOIN note 产出，字段与前端收藏页契约一致。
 */
import type { NoteRow } from "../../note/domain/note";

/**
 * 收藏列表项 DTO 文件，属于 favorite 模块的 dto 层。
 * FavoriteListItem 是对外响应结构（camelCase、时间为 ISO-8601 字符串）；
 * FavoriteNoteRow 是 SQL 查询的原始行类型（snake_case）；toFavoriteListItem 负责
 * 两者转换。由 FavoriteService.getFavorites 使用，响应契约对齐 Java 侧
 * NoteListItem 序列化结果并附加 favoritedAt 扩展字段。
 */

/**
 * 收藏列表项：字段与 GET /api/v1/notes 的 NoteListItem 完全一致（对应 Java Note 实体
 * camelCase 序列化），另加 favoritedAt（收藏时间，ISO-8601 字符串，对齐 Java Instant
 * 的 Jackson 默认序列化）。
 */
export interface FavoriteListItem {
  /** 笔记 ID。 */
  id: number;
  /** 笔记作者的用户 ID（注意不是收藏者；收藏者即当前登录用户）。 */
  userId: number;
  /** 笔记标题。 */
  title: string;
  /** 笔记正文；发布时允许为空。 */
  content: string | null;
  /** 可见性（PUBLIC/PRIVATE 等）；收藏列表只会出现 PUBLIC。 */
  visibility: string;
  /** 审核状态；收藏列表只会出现 APPROVED。 */
  status: string;
  /** 分类 ID；未分类为 null。 */
  categoryId: number | null;
  /** 纬度；未打卡位置为 null。 */
  locationLat: number | null;
  /** 经度；未打卡位置为 null。 */
  locationLng: number | null;
  /** 笔记创建时间，ISO-8601 字符串。 */
  createdAt: string;
  /** 笔记更新时间，ISO-8601 字符串。 */
  updatedAt: string;
  /** 当前用户收藏该笔记的时间，ISO-8601 字符串；来自 user_favorite.created_at。 */
  favoritedAt: string;
}

/** 收藏列表查询行：note 全列 + user_favorite.created_at 别名 favorited_at。 */
export type FavoriteNoteRow = NoteRow & { favorited_at: unknown };

/** 把时间值统一序列化为 ISO-8601 字符串；空值返回空串，对齐 Java Instant 的输出风格。 */
function iso(value: unknown): string {
  // 返回空字符串而非 "null"/"undefined"，避免脏文本进入 JSON 响应。
  if (value == null) {
    return "";
  }
  // pg timestamptz 正常返回 Date；字符串分支兼容手写 SQL 直接返回文本的情况。
  return value instanceof Date ? value.toISOString() : String(value);
}

/** 把数值列（可能以 string/bigint 形式返回）安全转为 number；无法解析时返回 null 而非 NaN。 */
function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  const n = typeof value === "number" ? value : Number(value);
  // NaN/Infinity 一律视为无效数据返回 null，防止污染响应体。
  return Number.isFinite(n) ? n : null;
}

/** 把 SQL 查询行转换为响应 DTO：snake_case 列 → camelCase 字段 + ISO 时间字符串。 */
export function toFavoriteListItem(row: FavoriteNoteRow): FavoriteListItem {
  return {
    // 直传列：类型与命名一一对应，无需转换。
    id: row.id,
    userId: row.user_id,
    title: row.title,
    content: row.content,
    visibility: row.visibility,
    status: row.status,
    categoryId: row.category_id,
    // 经纬度与时间列经工具函数归一化，保证 JSON 序列化结果稳定可预期。
    locationLat: toNumber(row.location_lat),
    locationLng: toNumber(row.location_lng),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    favoritedAt: iso(row.favorited_at),
  };
}
