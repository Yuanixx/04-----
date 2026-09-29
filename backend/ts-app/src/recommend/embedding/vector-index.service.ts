/**
 * @file vector-index.service.ts
 * @brief 向量索引服务：确定性 embedding 生成与 pgvector/Redis 双写。
 * @description generateDeterministicEmbedding 由 noteId+标签哈希生成 128 维向量（无需真实模型制品）；writeNoteEmbedding 先写 Redis 副本（rec:note:embedding:{id}）再 upsert pgvector。pgvector 瞬时失败必须向上传播给事件消费边界（下次事件重试），绝不内部吞错假装修复。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { javaStringHashCode } from "../../common/utils/java-hash";
import { NoteEmbeddingRepository } from "../repository/note-embedding.repository";
import { EMBEDDING_DIM } from "../feature/feature-definition";

/**
 * 向量写入与用户候选缓存服务。笔记向量先写 Redis，再幂等写入 pgvector；数据库异常向事件
 * 消费边界传播，以便重试或进入 DLQ，后续事件仍可再次尝试。Redis 中的笔记向量只是副本，
 * 当前 {@code VectorRecall} 不会据此计算候选；真正的召回降级另走用户候选缓存、热门池和数据库新鲜度。
 *
 * 与 Java 的差异：String.format(Locale.ROOT, "%.6f", f) 由 Number.toFixed(6) 替代，
 * 两者对正常数值输出一致（舍入边界行为略有差异，见完成报告偏差说明）。
 */
@Injectable()
export class VectorIndexService {
  private static readonly MODEL_NAME = "deterministic";
  private static readonly MODEL_VERSION = "1.0";

  constructor(
    private readonly noteEmbeddingRepository: NoteEmbeddingRepository,
    @Inject(REDIS) private readonly redis: RedisClient,
  ) {}

  /** 写入 128 维笔记向量。Redis set 和 pgvector upsert 都可安全重放；数据库异常必须向上传播。 */
  async writeNoteEmbedding(
    noteId: number | null,
    embedding: Float32Array | null,
  ): Promise<void> {
    if (
      noteId == null ||
      embedding == null ||
      embedding.length !== EMBEDDING_DIM
    )
      return;

    const key = "rec:note:embedding:" + noteId;
    const val = Array.from(embedding, (v) => v.toFixed(6)).join(",");
    await this.redis.set(key, val);

    const vecStr = "[" + val + "]";
    await this.noteEmbeddingRepository.upsertNoteEmbedding(
      noteId,
      VectorIndexService.MODEL_NAME,
      VectorIndexService.MODEL_VERSION,
      vecStr,
      EMBEDDING_DIM,
    );
  }

  /**
   * 把候选 add/update 到用户 Redis ZSet 并把整个 key 的 TTL 重置为一小时。
   * 该方法不先清空旧成员，因而重复写入可能在 TTL 内保留本批未包含的历史候选。
   */
  async writeUserEmbeddingCache(
    userId: number | null,
    candidates: ReadonlyArray<readonly [number, number]> | null,
  ): Promise<void> {
    if (userId == null || candidates == null || candidates.length === 0) return;
    const key = "rec:vector:user:" + userId;
    for (const [noteId, score] of candidates) {
      await this.redis.zadd(key, score, String(noteId));
    }
    await this.redis.expire(key, 3600);
  }

  /** 生成可复现的 128 维 L2 归一化哈希向量，仅作为尚未接入真实向量制品时的基线。 */
  generateDeterministicEmbedding(
    noteId: number | null,
    tags: Iterable<string> | null,
  ): Float32Array {
    const emb = new Float32Array(EMBEDDING_DIM);
    const MASK = 0xffffffffffffffffn;
    let seed = BigInt(noteId ?? 0);
    if (tags != null) {
      for (const tag of tags) {
        seed = (seed * 31n + BigInt(javaStringHashCode(tag))) & MASK;
      }
    }
    let state = seed;
    let norm = 0.0;
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      state = (state * 6364136223846793005n + 1442695040888963407n) & MASK;
      const value = Math.fround(Number((state >> 33n) + 1n) / 1073741824 - 1.0);
      emb[i] = value;
      norm += value * value;
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < emb.length; i++) {
        const value = emb[i];
        // i < emb.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
        if (value == null) {
          continue;
        }
        emb[i] = Math.fround(value / Math.fround(norm));
      }
    }
    return emb;
  }
}
