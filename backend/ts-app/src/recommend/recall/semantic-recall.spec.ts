import { describe, expect, it, vi } from "vitest";
import type { AnnRepository } from "../retrieval/ann-repository";
import { SEMANTIC_SPACE } from "../retrieval/retrieval-space";
import { SemanticRecall } from "./semantic-recall";

/**
 * 语义召回通道的路径选择测试：用户向量优先、种子近邻降级、匿名与故障隔离。
 * 断言固定使用语义空间，避免与双塔向量召回读到同一空间导致两路完全重复。
 */
describe("SemanticRecallTest", () => {
  // 测试点：用户向量存在时直接返回 ANN 结果，不再触发种子近邻查询。
  it("prefersUserVectorPathAndSkipsSeedFallback", async () => {
    const ann = fakeAnn({
      byUser: [
        { noteId: 11, similarity: 0.9 },
        { noteId: 12, similarity: 0.8 },
      ],
    });

    const results = await new SemanticRecall(ann.repository).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 10,
    });

    expect(results).toEqual([
      { noteId: 11, channelId: "semantic", score: 0.9 },
      { noteId: 12, channelId: "semantic", score: 0.8 },
    ]);
    expect(ann.nearestNotesByUserVector).toHaveBeenCalledWith(
      SEMANTIC_SPACE,
      7,
      10,
    );
    expect(ann.nearestNotesByUserSeed).not.toHaveBeenCalled();
  });

  // 测试点：没有用户向量时用同一语义空间的种子近邻，且仍以 semantic 通道名返回。
  it("fallsBackToSeedNoteNeighbours", async () => {
    const ann = fakeAnn({
      byUser: [],
      bySeed: [{ noteId: 21, similarity: 0.72 }],
    });

    const results = await new SemanticRecall(ann.repository).recall({
      userId: 7,
      sessionId: "session",
      maxCandidates: 10,
    });

    expect(results).toEqual([
      { noteId: 21, channelId: "semantic", score: 0.72 },
    ]);
    expect(ann.nearestNotesByUserSeed).toHaveBeenCalledWith(
      SEMANTIC_SPACE,
      7,
      10,
    );
  });

  // 测试点：匿名用户没有可用语义向量，应直接返回空且不查库。
  it("returnsNothingForAnonymousUser", async () => {
    const ann = fakeAnn({});

    const results = await new SemanticRecall(ann.repository).recall({
      userId: null,
      sessionId: "anonymous",
      maxCandidates: 10,
    });

    expect(results).toEqual([]);
    expect(ann.nearestNotesByUserVector).not.toHaveBeenCalled();
    expect(ann.nearestNotesByUserSeed).not.toHaveBeenCalled();
  });

  // 测试点：数据库异常只影响本通道，必须吞掉并返回空列表。
  it("swallowsDatabaseFailures", async () => {
    const ann = fakeAnn({ error: new Error("pgvector unavailable") });

    await expect(
      new SemanticRecall(ann.repository).recall({
        userId: 7,
        sessionId: "session",
        maxCandidates: 10,
      }),
    ).resolves.toEqual([]);
  });
});

interface FakeOptions {
  byUser?: Array<{ noteId: number; similarity: number }>;
  bySeed?: Array<{ noteId: number; similarity: number }>;
  error?: Error;
}

/** 组装假 AnnRepository：默认返回空结果，保证只断言通道自身的路径选择。 */
function fakeAnn(options: FakeOptions) {
  const nearestNotesByUserVector = vi.fn(async () => {
    if (options.error != null) throw options.error;
    return options.byUser ?? [];
  });
  const nearestNotesByUserSeed = vi.fn(async () => options.bySeed ?? []);
  const repository = {
    nearestNotesByUserVector,
    nearestNotesByUserSeed,
  } as unknown as AnnRepository;
  return { repository, nearestNotesByUserVector, nearestNotesByUserSeed };
}
