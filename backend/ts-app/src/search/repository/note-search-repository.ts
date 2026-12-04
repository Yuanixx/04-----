/**
 * @file note-search-repository.ts
 * @brief ES 索引仓储：save/deleteById 的薄封装。
 * @description 异常原样向上传播给事件边界触发 DLQ，不在本层吞掉或改写错误语义。
 */
import { Inject, Injectable } from "@nestjs/common";
import {
  ELASTICSEARCH_CLIENT,
  ElasticsearchClient,
} from "../config/elasticsearch-client";
import { NoteDocument } from "../domain/note-document";

/**
 * 笔记 ES 文档的持久化边界，供搜索服务和 Kafka 索引消费者保存、删除快照，
 * 对应 Java NoteSearchRepository（ElasticsearchRepository<NoteDocument, Long>）。
 * ES 未启用时 client 为 null，写操作抛错向上传播（与 Java 中 repository 仅
 * 在 ES 启用时装配的语义一致，异常需传播到消费边界进入 DLQ）。
 */
@Injectable()
export class NoteSearchRepository {
  constructor(
    @Inject(ELASTICSEARCH_CLIENT)
    private readonly client: ElasticsearchClient | null,
  ) {}

  /**
   * 以笔记 ID 为文档 _id 全量覆盖写入 notes 索引（对应 Java repository.save）。
   * 幂等：同一笔记重复写入是覆盖而非新增；写失败异常上抛，由消费边界进 DLQ。
   */
  async save(doc: NoteDocument): Promise<void> {
    // client 为 null 说明 ES 未启用：必须失败上抛而不是静默返回，
    // 否则会造成“看似已索引、实际无文档”的数据不一致。
    if (!this.client) {
      throw new Error("Elasticsearch is not enabled");
    }
    await this.client.index({
      // 固定写 notes 索引；_id 取笔记 ID 字符串化，保证幂等覆盖。
      index: "notes",
      id: String(doc.id),
      // 字段逐一显式映射：undefined 归一为 null（对齐 Java 部分构造语义），
      // 计数缺省补 0，createdAt 转 ISO-8601 字符串以匹配 ES Date 映射。
      document: {
        id: doc.id ?? null,
        title: doc.title ?? null,
        content: doc.content ?? null,
        userId: doc.userId ?? null,
        authorName: doc.authorName ?? null,
        categoryId: doc.categoryId ?? null,
        tags: doc.tags ?? [],
        status: doc.status ?? null,
        visibility: doc.visibility ?? null,
        likeCount: doc.likeCount ?? 0,
        commentCount: doc.commentCount ?? 0,
        createdAt:
          doc.createdAt instanceof Date
            ? doc.createdAt.toISOString()
            : (doc.createdAt ?? null),
        location: doc.location ?? null,
      },
    });
  }

  /**
   * 按笔记 ID 从 notes 索引删除文档（对应 Java repository.deleteById）。
   * 与 save 相同的启用守卫：ES 关闭时抛错上传播，触发消费侧 DLQ 流程。
   * 文档本就不存在时删除的目标状态已满足，404 视为成功：否则重复的“不可见状态”事件
   * 与 DLQ 重放会因为幂等删除把正常流程推进死信队列。
   */
  async deleteById(noteId: number): Promise<void> {
    if (!this.client) {
      throw new Error("Elasticsearch is not enabled");
    }
    try {
      await this.client.delete({ index: "notes", id: String(noteId) });
    } catch (error) {
      if (isDocumentMissing(error)) return;
      throw error;
    }
  }
}

/** 识别 ES 文档不存在：客户端在 v8/v9 可能抛 ResponseError（顶层 statusCode）或返回带 meta 的错误对象。 */
function isDocumentMissing(error: unknown): boolean {
  if (error == null || typeof error !== "object") return false;
  const direct = (error as { statusCode?: unknown }).statusCode;
  if (direct === 404) return true;
  const meta = (error as { meta?: { statusCode?: unknown } }).meta;
  return meta?.statusCode === 404;
}
