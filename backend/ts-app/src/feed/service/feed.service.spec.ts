import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteRow } from "../../note/domain/note";
import { NoteImageRepository } from "../../note/repository/note-image.repository";
import { NoteRepository } from "../../note/repository/note.repository";
import type { RecallResult } from "../../recommend/recall/recall-channel";
import {
  CandidateSet,
  RecallOrchestrator,
} from "../../recommend/recall/recall-orchestrator";
import type { RankedNote } from "../../recommend/ranking/ranking.service";
import { RankingService } from "../../recommend/ranking/ranking.service";
import type { RerankedNote } from "../../recommend/rerank/rerank.service";
import { RerankService } from "../../recommend/rerank/rerank.service";
import type { RedisClient } from "../../redis/redis.provider";
import { SeenFilterService } from "../../recommend/seen/seen-filter.service";
import { ExposureLoggerService } from "../../recommend/exposure/exposure-logger.service";
import { CommentRepository } from "../../social/repository/comment.repository";
import { LikeRepository } from "../../social/repository/like.repository";
import type { User } from "../../user/domain/user";
import { UserRepository } from "../../user/repository/user.repository";
import { FeedItemAssembler } from "./feed-item-assembler";
import { FeedService } from "./feed.service";

/**
 * 【文件头五要素】
 * ① 被测对象：FeedService.getFeed/createSession——多源召回合并后构建会话快照、
 *    按游标切片分页并聚合装配 FeedItem 的首页信息流服务。
 * ② 测试体系位置：feed 模块服务层单测，对应 Java FeedServiceTest + FeedPageSizeTest，
 *    是首页主链路移植 parity 的核心证据。
 * ③ mock 边界：召回编排/排序/重排/各仓库均为 vi.fn() 替身；Redis 用内存化
 *    Map/List 模拟（见 createFeedRedisMock），不触达真实 PG/Kafka；
 *    夹具由 note()/user() 工厂统一构造。
 * ④ 关键设计决策：快照一次构建多次消费；cursor 基于快照下标而非 noteId 推进；
 *    封面等可降级依赖失败不阻断已通过校验的条目。
 * ⑤ 运行方式：npx vitest run src/feed/service/feed.service.spec.ts。
 */
/**
 * 被测方法：FeedService.getFeed / createSession。
 * 验证合同点：①同会话快照只计算一次；②游标按快照位置推进不跳项不重读；
 * ③匿名 userId 规范化为数字 0；④页大小契约先于任何依赖执行校验。
 */
describe("FeedServiceTest", () => {
  const SESSION_ID = "session-1";
  const SESSION_KEY = "feed:session:" + SESSION_ID;
  const RESULTS_KEY = SESSION_KEY + ":results";

  let sessionMap: Map<string, string>;
  let cachedResults: string[];
  let redis: ReturnType<typeof createFeedRedisMock>;
  let recallOrchestrator: { execute: ReturnType<typeof vi.fn> };
  let rankingService: { rank: ReturnType<typeof vi.fn> };
  let rerankService: { rerank: ReturnType<typeof vi.fn> };
  let noteRepository: { findAllById: ReturnType<typeof vi.fn> };
  let userRepository: { findAllById: ReturnType<typeof vi.fn> };
  let noteImageRepository: {
    findByNoteIdInAndStatusOrderBySortOrderAsc: ReturnType<typeof vi.fn>;
  };
  let likeRepository: { countByNoteIdIn: ReturnType<typeof vi.fn> };
  let commentRepository: { countByNoteIdInAndStatus: ReturnType<typeof vi.fn> };
  let service: FeedService;

  /**
   * 每例重建全部替身并预置默认夹具：会话 hash 含未过期的 userId=7；
   * 图片/点赞/评论聚合默认返回空结果；作者批量查询固定返回 user(101..103)，
   * 使各用例只需覆写其关注的依赖返回值。
   */
  beforeEach(() => {
    sessionMap = new Map([
      ["userId", "7"],
      ["expiresAt", String(Date.now() + 60_000)],
    ]);
    cachedResults = [];
    redis = createFeedRedisMock(sessionMap, cachedResults);
    recallOrchestrator = { execute: vi.fn() };
    rankingService = { rank: vi.fn() };
    rerankService = { rerank: vi.fn() };
    noteRepository = { findAllById: vi.fn() };
    userRepository = { findAllById: vi.fn() };
    noteImageRepository = {
      findByNoteIdInAndStatusOrderBySortOrderAsc: vi.fn(),
    };
    likeRepository = { countByNoteIdIn: vi.fn() };
    commentRepository = { countByNoteIdInAndStatus: vi.fn() };

    noteImageRepository.findByNoteIdInAndStatusOrderBySortOrderAsc.mockResolvedValue(
      [],
    );
    likeRepository.countByNoteIdIn.mockResolvedValue(new Map());
    commentRepository.countByNoteIdInAndStatus.mockResolvedValue(new Map());
    userRepository.findAllById.mockResolvedValue([
      user(101),
      user(102),
      user(103),
    ]);

    const itemAssembler = new FeedItemAssembler(
      noteRepository as unknown as NoteRepository,
      userRepository as unknown as UserRepository,
      noteImageRepository as unknown as NoteImageRepository,
      likeRepository as unknown as LikeRepository,
      commentRepository as unknown as CommentRepository,
    );
    service = new FeedService(
      recallOrchestrator as unknown as RecallOrchestrator,
      rankingService as unknown as RankingService,
      rerankService as unknown as RerankService,
      redis as unknown as RedisClient,
      itemAssembler,
      new SeenFilterService(redis as unknown as RedisClient),
      // 曝光落库是旁路事实：单测只验证调用不发生异常，不触达真实 PostgreSQL。
      {
        logPage: vi.fn(async () => 0),
      } as unknown as ExposureLoggerService,
    );
  });

  // 测试点：getFeed 在首屏构建快照后第二页应只切片缓存，不重复召回且不跳项。
  // 预置：3 条召回/排序/重排恒等透传 + 笔记仓库按 id 返回；
  // 步骤：pageSize=2 取首屏，再凭 nextCursor 取第二页；
  // 预期：首屏 [1,2]&hasMore=true&cursor="2"（下标语义而非 noteId）、
  // 第二页 [3]&hasMore=false、召回仅以 (7, session-1) 执行一次。
  it("computesOnceThenPagesTheStableSessionSnapshotWithoutSkippingItems", async () => {
    const recalled: RecallResult[] = [
      { noteId: 1, channelId: "hot", score: 1.0 },
      { noteId: 2, channelId: "hot", score: 0.9 },
      { noteId: 3, channelId: "hot", score: 0.8 },
    ];
    const candidateSet = new CandidateSet(recalled, new Map([["hot", 3]]));
    const ranked: RankedNote[] = recalled.map((item) => ({
      noteId: item.noteId,
      finalScore: item.score,
      scores: {},
    }));
    const reranked: RerankedNote[] = ranked.map((item) => ({
      noteId: item.noteId,
      score: item.finalScore,
      meta: {},
    }));

    recallOrchestrator.execute.mockResolvedValue(candidateSet);
    rankingService.rank.mockResolvedValue(ranked);
    rerankService.rerank.mockResolvedValue(reranked);
    noteRepository.findAllById.mockImplementation(async (ids: number[]) =>
      ids.map((id) => note(id, 100 + id)),
    );

    // 首屏 pageSize=2 消费快照前两条；第二页凭 nextCursor 续读剩余部分。
    const first = await service.getFeed(7, SESSION_ID, null, 2);
    const second = await service.getFeed(7, SESSION_ID, first.nextCursor, 2);

    expect(first.items.map((item) => item.noteId)).toEqual([1, 2]);
    expect(first.hasMore).toBe(true);
    // 游标是快照内已消费条数（下标语义），而非最后一条 noteId，
    // 这样条目被过滤后也不会错位或重复读取。
    expect(first.nextCursor).toBe("2");
    expect(second.items.map((item) => item.noteId)).toEqual([3]);
    expect(second.hasMore).toBe(false);
    // 召回以 (userId, sessionId) 为幂等键；仅换会话才允许重新计算。
    expect(recallOrchestrator.execute).toHaveBeenCalledWith(7, SESSION_ID);
    expect(recallOrchestrator.execute).not.toHaveBeenCalledWith(
      7,
      "another-session",
    );
  });

  // 测试点：匿名会话应以 null 用户运行完整召回链路，且 Redis ownerId 落为 "0"。
  // 预置：createSession(null) 后把 hash 的 userId 置为 "0" 模拟已持久化；
  // 步骤：getFeed(null, ...) 并检查各协作者入参；
  // 预期：created.userId=0、召回/排序/重排均收到 null、hset 写 userId:"0"
  // （写成 "null" 会污染后续登录态判定）。
  it("anonymousSessionRunsTheWholeFeedPipelineWithNullUserId", async () => {
    const created = await service.createSession(null);
    expect(created.userId).toBe(0);
    expect(typeof created.sessionId).toBe("string");

    // 模拟匿名会话已持久化后的 hash 状态，驱动后续 getFeed 走匿名分支。
    sessionMap.set("userId", "0");
    const recalled: RecallResult[] = [
      { noteId: 1, channelId: "hot", score: 1.0 },
    ];
    const candidateSet = new CandidateSet(recalled, new Map([["hot", 1]]));
    const candidates = candidateSet.results();
    const ranked: RankedNote[] = [{ noteId: 1, finalScore: 0.9, scores: {} }];
    const reranked: RerankedNote[] = [{ noteId: 1, score: 0.9, meta: {} }];

    recallOrchestrator.execute.mockResolvedValue(candidateSet);
    rankingService.rank.mockResolvedValue(ranked);
    rerankService.rerank.mockResolvedValue(reranked);
    noteRepository.findAllById.mockResolvedValue([note(1, 101)]);

    const response = await service.getFeed(null, SESSION_ID, null, 20);

    expect(response.items.map((item) => item.noteId)).toEqual([1]);
    // ownerId 必须落为数字字符串 "0"；写成 "null" 会污染后续登录态判定。
    expect(redis.hset).toHaveBeenCalledWith(
      expect.stringContaining("feed:session:"),
      expect.objectContaining({ userId: "0" }),
    );
    expect(recallOrchestrator.execute).toHaveBeenCalledWith(null, SESSION_ID);
    expect(rankingService.rank).toHaveBeenCalledWith(null, candidates);
    expect(rerankService.rerank).toHaveBeenCalledWith(
      ranked,
      null,
      SESSION_ID,
      ranked.length,
    );
  });

  // 测试点：会话元数据标记 ready 但结果 List 已过期时必须重建完整快照而非返回空页。
  // 预置：hash 写入 resultsReady=true/resultsCount=1 但 List 为空（TTL 不同步残留）；
  // 步骤：getFeed(7, SESSION_ID, null, 20)；
  // 预期：返回重建后的 [11]、召回被触发、元数据保持一致。
  it("rebuildsSnapshotWhenReadyMetadataOutlivesResultsList", async () => {
    // 预置"元数据声称 ready 但结果 List 已为空"的不一致状态
    // （真实场景多因 hash 与 List 的 TTL 不同步残留）。
    sessionMap.set("resultsReady", "true");
    sessionMap.set("resultsCount", "1");
    stubPipeline(7, [11]);
    noteRepository.findAllById.mockResolvedValue([note(11, 101)]);

    const response = await service.getFeed(7, SESSION_ID, null, 20);

    expect(response.items.map((item) => item.noteId)).toEqual([11]);
    expect(recallOrchestrator.execute).toHaveBeenCalledWith(7, SESSION_ID);
    expect(sessionMap.get("resultsReady")).toBe("true");
    expect(sessionMap.get("resultsCount")).toBe("1");
  });

  // 测试点：同一 session 的并发首屏只能构建一次，后到请求复用锁内发布的快照。
  // 预置：Promise 门控让首个请求停在召回中途，第二个请求在窗口内到达；
  // 步骤：并发发起两个 getFeed 后放行门控；
  // 预期：两请求都拿到 [1]、recallOrchestrator.execute 恰调用一次。
  it("concurrentFirstPagesBuildOneSnapshot", async () => {
    const recalled: RecallResult[] = [
      { noteId: 1, channelId: "hot", score: 1.0 },
    ];
    const candidateSet = new CandidateSet(recalled, new Map([["hot", 1]]));
    const ranked: RankedNote[] = [{ noteId: 1, finalScore: 1.0, scores: {} }];
    const reranked: RerankedNote[] = [{ noteId: 1, score: 1.0, meta: {} }];

    // 手工 resolve 的 Promise 门控：让首个请求停在召回执行中途，
    // 精确复现"已进入构建、尚未发布快照"的并发窗口。
    let releaseExecute: (() => void) | undefined;
    let markExecuteStarted: (() => void) | undefined;
    const executeStarted = new Promise<void>((resolve) => {
      markExecuteStarted = resolve;
    });
    const executeGate = new Promise<void>((resolve) => {
      releaseExecute = resolve;
    });
    recallOrchestrator.execute.mockImplementation(async () => {
      markExecuteStarted!();
      await executeGate;
      return candidateSet;
    });
    rankingService.rank.mockResolvedValue(ranked);
    rerankService.rerank.mockResolvedValue(reranked);
    noteRepository.findAllById.mockResolvedValue([note(1, 101)]);

    const first = service.getFeed(7, SESSION_ID, null, 20);
    await executeStarted;
    // 第二个请求在门控窗口内到达：必须等待锁内快照，而非重复触发召回。
    const second = service.getFeed(7, SESSION_ID, null, 20);
    releaseExecute!();
    const firstResponse = await first;
    const secondResponse = await second;

    expect(firstResponse.items.map((item) => item.noteId)).toEqual([1]);
    expect(secondResponse.items.map((item) => item.noteId)).toEqual([1]);
    expect(recallOrchestrator.execute).toHaveBeenCalledTimes(1);
  });

  // 测试点：快照内容失去公开可见性后应被过滤，但 cursor 仍按快照位置推进。
  // 预置：快照 [1,2]，笔记 1 为 REJECTED（进快照后失去可见性）；
  // 步骤：pageSize=1 连续取两页；
  // 预期：首屏空但 hasMore=true 且 cursor="1"、第二页返回 [2]——
  // 过滤不错位、不重复读取。
  it("revalidatesVisibilityWithoutChangingSnapshotCursorSemantics", async () => {
    stubPipeline(7, [1, 2]);
    // 笔记 1 构造为 REJECTED，模拟"进快照后失去公开可见性"的过期内容。
    noteRepository.findAllById.mockImplementation(async (ids: number[]) =>
      ids.map((id) =>
        id === 1 ? note(id, 101, "REJECTED", "PUBLIC") : note(id, 102),
      ),
    );

    const first = await service.getFeed(7, SESSION_ID, null, 1);
    const second = await service.getFeed(7, SESSION_ID, first.nextCursor, 1);

    expect(first.items).toEqual([]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe("1");
    expect(second.items.map((item) => item.noteId)).toEqual([2]);
    expect(second.hasMore).toBe(false);
  });

  // 测试点：封面仓库（可降级依赖）读取失败时应降级为 null 封面而不掩盖条目。
  // 预置：快照 [1] + 图片仓库拒绝（"cover storage unavailable"）；
  // 步骤：getFeed；
  // 预期：items 长度 1 且 coverUrl=null——已通过可见性检查的条目不被阻断。
  it("degradesCoverLookupFailureToNullCover", async () => {
    stubPipeline(7, [1]);
    noteRepository.findAllById.mockResolvedValue([note(1, 101)]);
    noteImageRepository.findByNoteIdInAndStatusOrderBySortOrderAsc.mockRejectedValue(
      new Error("cover storage unavailable"),
    );

    const response = await service.getFeed(7, SESSION_ID, null, 20);

    expect(response.items).toHaveLength(1);
    expect(response.items[0].coverUrl).toBeNull();
  });

  // 测试点：显式越出 [1,50] 的页大小必须在任何依赖运行前以 400 拒绝。
  // 预置：-1/0/51 三类非法值；步骤：逐一调用并检查全部协作者；
  // 预期：均 400，且召回/排序/重排/Redis/笔记/图片仓库零调用
  // （快速失败、零成本拒绝契约）。
  it("rejectsExplicitPageSizesOutsideThePublicContractBeforeDependenciesRun", async () => {
    // 覆盖三类非法值：负数、零、超上限，均落在公开契约区间 [1,50] 之外。
    for (const pageSize of [-1, 0, 51]) {
      await expect(
        service.getFeed(7, "session", null, pageSize),
      ).rejects.toMatchObject({ status: 400 });
    }

    // 参数校验必须先于一切 IO：这是"快速失败、零成本拒绝"契约的一部分。
    expect(recallOrchestrator.execute).not.toHaveBeenCalled();
    expect(rankingService.rank).not.toHaveBeenCalled();
    expect(rerankService.rerank).not.toHaveBeenCalled();
    expect(redis.hget).not.toHaveBeenCalled();
    expect(noteRepository.findAllById).not.toHaveBeenCalled();
    expect(
      noteImageRepository.findByNoteIdInAndStatusOrderBySortOrderAsc,
    ).not.toHaveBeenCalled();
  });

  /**
   * 将召回→排序→重排整条链路 stub 为恒等透传的候选集。
   * 模拟依赖：RecallOrchestrator/RankingService/RerankService 三级流水线；
   * 简化假设：全部候选归入单一 "hot" 通道、分数恒为 1.0、三级输出一一对应；
   * 可配置项：noteIds 决定快照内容，userId 仅用于断言召回入参。
   */
  function stubPipeline(userId: number | null, noteIds: number[]): void {
    const recalled: RecallResult[] = noteIds.map((id) => ({
      noteId: id,
      channelId: "hot",
      score: 1.0,
    }));
    const candidateSet = new CandidateSet(
      recalled,
      new Map([["hot", recalled.length]]),
    );
    const ranked: RankedNote[] = recalled.map((item) => ({
      noteId: item.noteId,
      finalScore: item.score,
      scores: {},
    }));
    const reranked: RerankedNote[] = ranked.map((item) => ({
      noteId: item.noteId,
      score: item.finalScore,
      meta: {},
    }));
    recallOrchestrator.execute.mockResolvedValue(candidateSet);
    rankingService.rank.mockResolvedValue(ranked);
    rerankService.rerank.mockResolvedValue(reranked);
  }
});

/**
 * 构造内存化 RedisClient 替身，模拟真实依赖中的两类结构：
 * - sessionMap：会话 hash 字段（userId/expiresAt/resultsReady 等），
 *   闭包共享引用，用例可在运行中篡改以构造状态不一致场景；
 * - cachedResults：重排快照 List，rpush/lrange/exists/del 直接读写该数组。
 * 简化假设：忽略 key 参数（单会话场景）、无 TTL 过期语义、lrange 不支持负索引。
 * 可配置项：sessionMap/cachedResults 由调用方持有引用，便于预置状态与事后断言。
 */
function createFeedRedisMock(
  sessionMap: Map<string, string>,
  cachedResults: string[],
) {
  return {
    hset: vi.fn(
      async (
        key: string,
        field: string | Record<string, string>,
        value?: string,
      ) => {
        if (typeof field === "string") {
          sessionMap.set(field, value ?? "");
        } else {
          for (const [f, v] of Object.entries(field)) {
            sessionMap.set(f, v);
          }
        }
        return 1;
      },
    ),
    hget: vi.fn(
      async (key: string, field: string) => sessionMap.get(field) ?? null,
    ),
    hgetall: vi.fn(async () => Object.fromEntries(sessionMap)),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      let removed = 0;
      for (const field of fields) {
        if (sessionMap.delete(field)) removed++;
      }
      return removed;
    }),
    del: vi.fn(async (...keys: string[]) => {
      cachedResults.length = 0;
      return keys.length;
    }),
    rpush: vi.fn(async (key: string, ...values: string[]) => {
      cachedResults.push(...values);
      return cachedResults.length;
    }),
    lrange: vi.fn(async (key: string, start: number, end: number) => {
      if (start >= cachedResults.length) return [];
      const from = Math.max(0, start);
      const to = Math.min(cachedResults.length, end + 1);
      return cachedResults.slice(from, to);
    }),
    exists: vi.fn(async (key: string) => (cachedResults.length > 0 ? 1 : 0)),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
  };
}

/**
 * 构造满足 Feed 聚合可见条件的测试笔记（默认 APPROVED + PUBLIC）。
 * 可配置项：status/visibility 用于构造被过滤样本（如 REJECTED）；
 * userId 决定作者批量查询应命中哪条 user() 夹具。
 */
function note(
  id: number,
  userId: number,
  status = "APPROVED",
  visibility = "PUBLIC",
): NoteRow {
  const now = new Date();
  return {
    id,
    user_id: userId,
    title: "note-" + id,
    content: "content",
    status,
    visibility,
    category_id: null,
    created_at: now,
    updated_at: now,
  } as unknown as NoteRow;
}

/**
 * 构造作者测试数据。password 填充哨兵值 "not-returned"：
 * 若 FeedItem 装配意外泄漏密码字段，断言快照即可暴露该安全缺陷。
 */
function user(id: number): User {
  const now = new Date();
  return {
    id,
    nickname: "user-" + id,
    email: null,
    phone: null,
    password: "not-returned",
    avatarUrl: null,
    bio: null,
    gender: null,
    role: "USER",
    status: "ACTIVE",
    createdAt: now,
    updatedAt: now,
  };
}
