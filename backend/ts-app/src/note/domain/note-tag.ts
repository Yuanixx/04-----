/**
 * @file note-tag.ts
 * @brief 笔记标签实体类型与行映射函数。
 * @description 定义 NoteTagRow 与 toNoteTag；标签以 (note_id, tag) 关联存储，行为投影与画像聚合共享同一来源。
 */
import type { Selectable } from "kysely";
import type { NoteTag as NoteTagTable } from "../../db/db.types";

/**
 * 笔记标签关联行，对应 note_tag 表（Java NoteTag 实体的 TS 映射）。
 * 无独立主键，tag 列即标签文本本身；复合主键 (note_id, tag) 在数据库层
 * 保证同一篇笔记不会重复打同一个标签。笔记详情与搜索建议均按 note_id 聚合本表。
 */
export type NoteTagRow = Selectable<NoteTagTable>;
