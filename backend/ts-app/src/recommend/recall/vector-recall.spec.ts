import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import type { NoteRepository } from "../repository/note.repository";
import type { AnnRepository } from "../retrieval/ann-repository";
import type { RetrievalSpacesService } from "../retrieval/retrieval-spaces.service";
import { TWO_TOWER_SPACE } from "../retrieval/retrieval-space";
import { VectorRecall } from "./vector-recall";

/**
 * 向量召回的四级降级契约：训练空间近邻 → 种子近邻 → Redis 热门池 → 数据库新鲜度。
 * 断言的是“走了哪一级”和“分数来源”，而不是 SQL 细节；最后一级仍需强制 APPROVED + PUBLIC，
 * 防止降级路径泄露不可推荐笔记。
 */
describe("VectorRecallTest", () => {
  // 测试点：用户向量近邻有结果时直接返回，不再触发种子、热门与新鲜度兜底。
  // 预置：用户向量返回两条近邻、种子近邻与 Redis 均可用；
  // 预期：结果为余弦分，且种子/pg 新鲜度查询都没有发生。
  it("prefersUserVectorNeighboursFromTrainedSpace", async () => {
    const { recall, ann, noteRepository } = build({
      byUser: [
        { noteId: 11, similarity: 0.93 },
        { noteId: 12, similarity: 0.81 },
      ],
    });

    const results = await recall.recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(results).toEqual([
      { noteId: 11, channelId: "vector", score: 0.93 },
      { noteId: 12, channelId: "vector", score: 0.81 },
    ]);
    expect(ann.nearestNotesByUserVector).toHaveBeenCalledWith(
      TWO_TOWER_SPACE,
      7,
      20,
    );
    expect(ann.nearestNotesByUserSeed).not.toHaveBeenCalled();
    expect(
      noteRepository.findTop30ByStatusAndVisibilityOrderByCreatedAtDesc,
    ).not.toHaveBeenCalled();
  });

  // 测试点：用户没有向量时用同一空间的种子近邻，空间参数必须一致。
  it("fallsBackToSeedNeighboursInSameSpace", async () => {
    const { recall, ann, redis } = build({
      byUser: [],
      bySeed: [{ noteId: 21, similarity: 0.66 }],
    });

    const results = await recall.recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(results).toEqual([
      { noteId: 21, channelId: "vector", score: 0.66 },
    ]);
    expect(ann.nearestNotesByUserSeed).toHaveBeenCalledWith(
      TWO_TOWER_SPACE,
      7,
      20,
    );
    expect(redis.zrevrange).not.toHaveBeenCalled();
  });

  // 测试点：无向量证据时用 Redis 热门池，分数按固定基点+千分位缩放，不与余弦分混淆。
  it("usesHotPoolWhenNoVectorEvidence", async () => {
    const { recall, noteRepository } = build({
      byUser: [],
      bySeed: [],
      hot: ["31", "500", "32", "250"],
    });

    const results = await recall.recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(results).toEqual([
      { noteId: 31, channelId: "vector", score: Math.fround(0.8) },
      { noteId: 32, channelId: "vector", score: Math.fround(0.55) },
    ]);
    expect(
      noteRepository.findTop30ByStatusAndVisibilityOrderByCreatedAtDesc,
    ).not.toHaveBeenCalled();
  });

  // 测试点：热门池也不可用时回落到数据库新鲜度，且必须只取 APPROVED+PUBLIC。
  it("databaseRecencyFallbackRequestsOnlyApprovedPublicNotes", async () => {
    const { recall, noteRepository } = build({
      byUser: [],
      bySeed: [],
      hot: null,
      recent: [{ id: 42, created_at: new Date() }],
    });

    const results = await recall.recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 20,
    });

    expect(results.map((r) => r.noteId)).toEqual([42]);
    expect(
      noteRepository.findTop30ByStatusAndVisibilityOrderByCreatedAtDesc,
    ).toHaveBeenCalledWith("APPROVED", "PUBLIC");
    expect(
      noteRepository.findTop30ByStatusAndVisibilityOrderByCreatedAtDesc,
    ).toHaveBeenCalledTimes(1);
  });

  // 测试点：匿名用户没有向量证据，跳过近邻查询但仍然可以走热门池兜底。
  it("skipsVectorQueriesForAnonymousUser", async () => {
    const { recall, ann, redis } = build({
      hot: ["31", "500"],
    });

    const results = await recall.recall({
      userId: null,
      sessionId: "anonymous",
      maxCandidates: 20,
    });

    expect(results.map((r) => r.noteId)).toEqual([31]);
    expect(ann.nearestNotesByUserVector).not.toHaveBeenCalled();
    expect(ann.nearestNotesByUserSeed).not.toHaveBeenCalled();
    expect(redis.zrevrange).toHaveBeenCalledTimes(1);
  });

  // 测试点：近邻查询抛错时整路返回空，不把异常抛给编排器（故障隔离）。
  it("returnsEmptyWhenAnnQueryFails", async () => {
    const { recall } = build({
      byUserError: new Error("pgvector unavailable"),
    });

    await expect(
      recall.recall({ userId: 7, sessionId: "session", maxCandidates: 20 }),
    ).resolves.toEqual([]);
  });
});

interface BuildOptions {
  byUser?: Array<{ noteId: number; similarity: number }>;
  bySeed?: Array<{ noteId: number; similarity: number }>;
  byUserError?: Error;
  hot?: string[] | null;
  recent?: Array<{ id: number; created_at: Date }>;
}

/** 组装被测通道与可断言协作者：默认所有外部依赖返回“无数据”。 */
function build(options: BuildOptions) {
  const ann = {
    nearestNotesByUserVector: vi.fn(async () => {
      if (options.byUserError != null) throw options.byUserError;
      return options.byUser ?? [];
    }),
    nearestNotesByUserSeed: vi.fn(async () => options.bySeed ?? []),
  } as unknown as AnnRepository & {
    nearestNotesByUserVector: ReturnType<typeof vi.fn>;
    nearestNotesByUserSeed: ReturnType<typeof vi.fn>;
  };
  const redis = {
    zrevrange: vi.fn(async () => options.hot ?? []),
  } as unknown as RedisClient;
  const noteRepository = {
    findTop30ByStatusAndVisibilityOrderByCreatedAtDesc: vi.fn(
      async () => options.recent ?? [],
    ),
  } as unknown as NoteRepository;
  const spaces = {
    vectorSpace: vi.fn(async () => TWO_TOWER_SPACE),
  } as unknown as RetrievalSpacesService;

  return {
    recall: new VectorRecall(redis, noteRepository, ann, spaces),
    ann,
    redis,
    noteRepository,
  };
}
