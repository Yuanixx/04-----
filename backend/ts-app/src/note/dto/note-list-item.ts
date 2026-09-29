/**
 * @file note-list-item.ts
 * @brief 笔记列表行 DTO：列表页所需的精简笔记投影。
 * @description 与详情响应分离，避免列表接口搬运大字段；字段集与前端瀑布流卡片契约一致。
 */
import type { NoteRow } from "../domain/note";

/**
 * 笔记列表项（对应 Java Note 实体的 JSON 序列化，camelCase）。
 * 列表端点对外契约与 Java 一致：实体含 content 正文，不含 TS NoteRow 多出的
 * view_count/like_count/comment_count/collect_count/share_count/location_name 列。
 * 时间以 ISO-8601 字符串输出（Java Instant 的 Jackson 默认序列化）。
 */
export interface NoteListItem {
  id: number;
  userId: number;
  title: string;
  content: string | null;
  visibility: string;
  status: string;
  categoryId: number | null;
  locationLat: number | null;
  locationLng: number | null;
  createdAt: string;
  updatedAt: string;
}

function iso(value: Date | string | null | undefined): string {
  if (value == null) {
    return "";
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 把 NoteRow 投影为列表项 DTO：snake_case 转 camelCase，时间统一 ISO 字符串，数值列容错解析。 */
export function toNoteListItem(row: NoteRow): NoteListItem {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    content: row.content,
    visibility: row.visibility,
    status: row.status,
    categoryId: row.category_id,
    locationLat: toNumber(row.location_lat),
    locationLng: toNumber(row.location_lng),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
