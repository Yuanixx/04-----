import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { NoteEmbeddingRepository } from "../repository/note-embedding.repository";
import { VectorIndexService } from "./vector-index.service";

/**
 * 向量索引写入重试语义测试。pgvector 的瞬时失败必须向上传播给事件消费边界，
 * 后续事件仍可再次尝试；Redis 副本与 upsert 顺序固定（对应 Java VectorIndexServiceTest）。
 */
describe("VectorIndexServiceTest", () => {
  // 测试点：writeNoteEmbedding 在 pgvector 瞬时失败后应向上传播错误，下次事件可重试成功。
  // 预置：upsert 首次拒绝（"pgvector offline"）、次次成功；
  // 步骤：连续两次写入并检查调用与参数；
  // 预期：首次抛原始错误、第二次正常完成、upsert 恰两次（不内部重试），
  // 参数为 (42,"deterministic","1.0","[...]",128)，Redis 副本先于 upsert 各写一次
  // 到 rec:note:embedding:42，向量维度恒为 128。
  it("retriesPgvectorOnTheNextEventAfterATransientFailure", async () => {
    const upsertNoteEmbedding = vi
      .fn()
      .mockRejectedValueOnce(new Error("pgvector offline"))
      .mockResolvedValueOnce(undefined);
    const repository = {
      upsertNoteEmbedding,
    } as unknown as NoteEmbeddingRepository;
    const set = vi.fn(async () => "OK");
    const redis = { set } as unknown as RedisClient;
    const service = new VectorIndexService(repository, redis);
    // 确定性向量由 noteId+标签哈希生成，测试无需真实模型制品。
    const embedding = service.generateDeterministicEmbedding(
      42,
      new Set(["java"]),
    );

    // 第一次调用在 upsert 处抛出原始错误（此时 Redis 副本已先行写入）。
    await expect(service.writeNoteEmbedding(42, embedding)).rejects.toThrow(
      "pgvector offline",
    );
    // 第二次事件重试成功，方法正常完成。
    await service.writeNoteEmbedding(42, embedding);

    // upsert 恰好执行两次：失败不在内部重试、成功不重复写入。
    expect(upsertNoteEmbedding).toHaveBeenCalledTimes(2);
    // 参数契约：模型名/版本固定，向量是 pgvector 文本格式 "[v1,v2,...]"，维度 128。
    expect(upsertNoteEmbedding).toHaveBeenNthCalledWith(
      1,
      42,
      "deterministic",
      "1.0",
      expect.stringMatching(/^\[.+\]$/),
      128,
    );
    // Redis 副本 key 固定为 rec:note:embedding:{id}，值为逗号分隔的定点小数文本。
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledWith(
      "rec:note:embedding:42",
      expect.any(String),
    );
    // 向量维度必须等于契约常量 EMBEDDING_DIM=128。
    expect(embedding).toHaveLength(128);
  });
});
