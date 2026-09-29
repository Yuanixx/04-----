/**
 * @file note.ts
 * @brief 笔记实体类型 NoteRow：cc_note 表的列级类型映射。
 * @description 作为 note 模块所有仓库/服务的行类型来源；计数字段可空（NULL 表示未统计），timestamptz 映射为 Date。新增列必须同步 db.types 与迁移。
 */
import type { Selectable } from "kysely";
import type { Note as NoteTable } from "../../db/db.types";

/**
 * 笔记实体行，对应 note 表（Java Note 实体的 TS 映射）。
 * 可见性使用 PUBLIC/PRIVATE/FOLLOWERS，审核状态使用 PENDING/APPROVED/REJECTED/DELETED；
 * 两者以字符串持久化，合法值由服务层校验。新建笔记默认为 PENDING。
 */
export type NoteRow = Selectable<NoteTable>;
