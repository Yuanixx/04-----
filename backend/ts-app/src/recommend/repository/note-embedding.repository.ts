/**
 * @file note-embedding.repository.ts
 * @brief embedding 仓库：pgvector upsert 与向量文本格式序列化。
 * @description upsertNoteEmbedding(noteId, model, version, vectorText, dim) 以 ON CONFLICT 覆盖写；vectorText 为 pgvector 文本格式 "[v1,v2,...]"，维度恒等于 EMBEDDING_DIM=128。
 */
import { Inject, Injectable } from "@nestjs/common";
import { DB, type Db, sql } from "../../db/kysely";

/**
 * note_embedding 表的幂等写入仓库：以 (note_id, model_name) 冲突键做 upsert。
 * 数据库异常向上传播，由事件消费边界决定重试或进入 DLQ（对应 Java VectorIndexService 的 upsert SQL）。
 */
@Injectable()
export class NoteEmbeddingRepository {
  constructor(@Inject(DB) private readonly db: Db) {}

  async upsertNoteEmbedding(
    noteId: number,
    modelName: string,
    modelVersion: string,
    vectorText: string,
    dim: number,
  ): Promise<void> {
    await this.db
      .insertInto("note_embedding")
      .values({
        note_id: noteId,
        model_name: modelName,
        model_version: modelVersion,
        // vectorText 形如 "[0.1,0.2,...]"，::vector 显式强转为 pgvector 类型。
        embedding: sql`${vectorText}::vector`,
        dim,
        // 时间戳由数据库时钟生成，避免应用服务器时钟漂移。
        created_at: sql`NOW()`,
      })
      // 同一 (note_id, model_name) 重复写入时整行覆盖，实现幂等 upsert；
      // EXCLUDED 引用本次待插入的新值。
      .onConflict((oc) =>
        oc.columns(["note_id", "model_name"]).doUpdateSet({
          embedding: sql`EXCLUDED.embedding`,
          model_version: sql`EXCLUDED.model_version`,
          dim: sql`EXCLUDED.dim`,
          created_at: sql`EXCLUDED.created_at`,
        }),
      )
      .execute();
  }
}
