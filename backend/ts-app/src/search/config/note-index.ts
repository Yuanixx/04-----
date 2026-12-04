/**
 * @file note-index.ts
 * @brief notes 索引的显式 mapping 与幂等初始化。
 * @description 搜索 DSL 用 term 精确过滤 status/visibility、用 prefix 匹配标题；若索引由动态 mapping 隐式创建，
 * 字符串字段会变成分词后的 text，term "APPROVED" 永远匹配不到，搜索在全链路里表现为零命中。
 * 因此索引必须在写入前用显式 mapping 创建：枚举/标签/作者走 keyword，标题与正文走 text。
 */
import type { ElasticsearchClient } from "./elasticsearch-client";

/** 笔记搜索索引名，与 NoteSearchRepository 写入、SearchService 查询共用同一常量。 */
export const NOTE_INDEX_NAME = "notes";

/**
 * notes 索引字段映射。与 NoteDocument 序列化字段一一对应：
 * status/visibility/tags/authorName 用 keyword 支撑 term 精确过滤与聚合，
 * title/content 用 standard 分词（集群未安装 ik 插件时不假设中文分词器），
 * createdAt 用 date 支撑排序，计数用 integer。
 */
export const NOTE_INDEX_MAPPINGS = {
  properties: {
    id: { type: "long" },
    title: {
      type: "text",
      analyzer: "standard",
      fields: { keyword: { type: "keyword", ignore_above: 256 } },
    },
    content: { type: "text", analyzer: "standard" },
    userId: { type: "long" },
    authorName: { type: "keyword" },
    categoryId: { type: "long" },
    tags: { type: "keyword" },
    status: { type: "keyword" },
    visibility: { type: "keyword" },
    likeCount: { type: "integer" },
    commentCount: { type: "integer" },
    createdAt: { type: "date" },
    location: { type: "keyword" },
  },
} as const;

/**
 * 幂等创建 notes 索引：已存在直接返回；并发启动竞争导致的
 * resource_already_exists_exception 视为成功，其余错误向上抛出由调用方决定降级。
 */
export async function ensureNoteIndex(
  client: ElasticsearchClient,
): Promise<void> {
  const exists = await client.indices.exists({ index: NOTE_INDEX_NAME });
  if (exists) return;
  try {
    await client.indices.create({
      index: NOTE_INDEX_NAME,
      mappings: NOTE_INDEX_MAPPINGS,
    });
  } catch (error) {
    if (isResourceAlreadyExists(error)) return;
    throw error;
  }
}

/** 识别索引已存在错误：多实例同时启动时只有一方能创建成功，另一方必须视为正常。 */
function isResourceAlreadyExists(error: unknown): boolean {
  const body = (error as { body?: { error?: { type?: unknown } } }).body;
  return body?.error?.type === "resource_already_exists_exception";
}
