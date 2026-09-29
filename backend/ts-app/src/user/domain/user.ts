/**
 * @file user.ts
 * @brief 用户实体类型 User 与 snake_case 行映射函数。
 * @description camelCase 实体（password 字段仅在内部流转，装配层不得泄漏到响应）；toUser 完成 Date 还原与字段改名，是仓库层的统一出口转换。
 */
import type { Selectable } from "../../db/kysely";
import type { CcUser } from "../../db/db.types";

/**
 * 用户实体，对应 cc_user 表（移植自 Java User.java）。
 * 密码保存 bcrypt 编码值；服务接受 ACTIVE/BANNED 状态和 USER/ADMIN 角色。
 * 实体包含密码哈希，不应直接序列化到 API。
 */
export interface User {
  id: number;
  nickname: string;
  email: string | null;
  phone: string | null;
  password: string;
  avatarUrl: string | null;
  bio: string | null;
  gender: string | null;
  role: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/** 将 cc_user 行转换为领域实体（列名 → camelCase）。 */
export function toUser(row: Selectable<CcUser>): User {
  return {
    id: row.id,
    nickname: row.nickname,
    email: row.email,
    phone: row.phone,
    password: row.password,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    gender: row.gender,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
