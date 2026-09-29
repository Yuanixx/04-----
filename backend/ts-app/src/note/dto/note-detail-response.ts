/**
 * @file note-detail-response.ts
 * @brief 笔记详情响应 DTO：正文 + 标签 + UPLOADED 图片投影。
 * @description 门禁通过后由 NoteService 投影组装；图片仅含 UPLOADED 状态，标签顺序与存储序一致。
 */
import type { NoteImageRow } from "../domain/note-image";
import type { NoteRow } from "../domain/note";

/**
 * 笔记详情的不可变公开传输契约（对应 Java NoteDetailResponse record），
 * 聚合已持久化笔记字段、UPLOADED 图片与标签。DTO 本身不执行可见性判断或数据库查询，
 * 必须由 NoteService 门禁后构造。
 */
export interface ImageResponse {
  id: number;
  url: string;
  width: number | null;
  height: number | null;
  sortOrder: number;
}

export interface NoteDetailResponse {
  id: number;
  userId: number;
  title: string;
  content: string | null;
  visibility: string;
  status: string;
  categoryId: number | null;
  locationLat: number | null;
  locationLng: number | null;
  createdAt: Date;
  updatedAt: Date;
  images: ImageResponse[];
  tags: string[];
}

/**
 * 从已授权实体和关联数据构造详情，null 图片/标签统一为空列表
 * （对应 Java NoteDetailResponse.from）。
 */
export function from(
  note: NoteRow,
  images: NoteImageRow[] | null,
  tags: string[] | null,
): NoteDetailResponse {
  const imageResponses: ImageResponse[] = (images ?? []).map((image) => ({
    id: image.id,
    url: image.url,
    width: image.width,
    height: image.height,
    sortOrder: image.sort_order,
  }));
  return {
    id: note.id,
    userId: note.user_id,
    title: note.title,
    content: note.content,
    visibility: note.visibility,
    status: note.status,
    categoryId: note.category_id,
    locationLat: note.location_lat != null ? Number(note.location_lat) : null,
    locationLng: note.location_lng != null ? Number(note.location_lng) : null,
    createdAt: note.created_at,
    updatedAt: note.updated_at,
    images: imageResponses,
    tags: tags == null ? [] : [...tags],
  };
}
