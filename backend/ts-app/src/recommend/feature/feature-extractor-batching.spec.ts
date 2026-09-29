import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { NoteRepository } from "../repository/note.repository";
import { NoteTagRepository } from "../repository/note-tag.repository";
import { NoteImageRepository } from "../repository/note-image.repository";
import { FeatureExtractor } from "./feature-extractor";
import { COARSE_DIM } from "./feature-definition";

/**
 * 排序内容特征必须按候选批量读取，避免粗排和精排产生逐条图片/标签 SQL
 * （对应 Java FeatureExtractorBatchingTest）。
 */
describe("FeatureExtractorBatchingTest", () => {
  // 测试点：extractCoarseFeatures 对 3 条候选应各只发起一次 IN 批量查询（图片计数与标签）。
  // 预置：Redis 全 null（统计走默认值）+ 批量方法返回预置数据 + 单条方法挂 mock；
  // 步骤：一次批量提取并检查调用；
  // 预期：产出 3 条 50 维向量、批量查询收到去重保序的 [1,2,3]、
  // 单条接口零调用——防止回归成 N+1 逐条 SQL。
  it("loadsImagesAndTagsOncePerFeatureBatch", async () => {
    // Redis 全部返回 null：统计走契约默认值，聚焦验证 SQL 批量化而非数据正确性。
    const redis = {
      hgetall: vi.fn(async () => null),
      zrevrange: vi.fn(async () => null),
      lrange: vi.fn(async () => null),
      get: vi.fn(async () => null),
    } as unknown as RedisClient;
    const findAllById = vi.fn(async () => [1, 2, 3].map((id) => note(id)));
    const notes = { findAllById } as unknown as NoteRepository;
    const findByNoteIdIn = vi.fn(async () => [
      { note_id: 1, tag: "java" },
      { note_id: 2, tag: "ml" },
    ]);
    // 单条读取方法故意挂上 mock：若实现退化成逐条查询，下方 not.toHaveBeenCalled 即失败。
    const findByNoteId = vi.fn();
    const tags = {
      findByNoteIdIn,
      findByNoteId,
    } as unknown as NoteTagRepository;
    const countByNoteIdIn = vi.fn(async () => [
      { noteId: 1, count: 2 },
      { noteId: 2, count: 1 },
    ]);
    const countByNoteId = vi.fn();
    const images = {
      countByNoteIdIn,
      countByNoteId,
    } as unknown as NoteImageRepository;
    const db = {} as unknown as Db;

    const extractor = new FeatureExtractor(redis, notes, tags, images, db);
    const candidates = [1, 2, 3].map((id) => ({
      noteId: id,
      score: 1.0,
      sourceChannel: "hot",
    }));

    const features = await extractor.extractCoarseFeatures(7, candidates);

    // 三条候选一一产出向量，且每条都是契约规定的 50 维。
    expect(features).toHaveLength(3);
    for (const feature of features) {
      expect(feature).toHaveLength(COARSE_DIM);
    }
    // 批量查询收到的 id 数组应去重且保持首次出现顺序。
    expect(countByNoteIdIn).toHaveBeenCalledWith([1, 2, 3]);
    expect(findByNoteIdIn).toHaveBeenCalledWith([1, 2, 3]);
    // 核心断言：单条接口必须零调用，防止回归成 N+1 逐条 SQL。
    expect(countByNoteId).not.toHaveBeenCalled();
    expect(findByNoteId).not.toHaveBeenCalled();
  });
});

/** 构造最小合规笔记快照，字段只需覆盖特征抽取实际读取的列。 */
function note(id: number) {
  const now = new Date();
  return {
    id,
    user_id: 100 + id,
    title: "note",
    content: "content",
    status: "APPROVED",
    visibility: "PUBLIC",
    created_at: now,
    updated_at: now,
  };
}
