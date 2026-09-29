/**
 * @file note-image.ts
 * @brief 笔记图片实体类型与行映射函数。
 * @description 定义 NoteImageRow（url/width/height/sort_order/status）及 toNoteImage 映射；status 仅 UPLOADED 参与对外投影，删除态图片不出现在详情中。
 */
import type { Selectable } from "kysely";
import type { NoteImage as NoteImageTable } from "../../db/db.types";

/**
 * 笔记图片实体行，对应 note_image 表（Java NoteImage 实体的 TS 映射）。
 * 字段含义：url 是对外可访问地址，文件本体不入库；width/height 可空，
 * 供前端占位防止布局抖动；sort_order 升序决定展示顺序，最小者视为封面；
 * status 支持软删除，读取侧只取 UPLOADED，物理文件延迟清理。
 */
export type NoteImageRow = Selectable<NoteImageTable>;
