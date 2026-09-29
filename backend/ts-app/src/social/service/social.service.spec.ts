import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import type { NoteRepository } from "../../note/repository/note.repository";
import type { RedisClient } from "../../redis/redis.provider";
import type { CommentRepository } from "../repository/comment.repository";
import { SocialService } from "./social.service";

/**
 * SocialService 的事务副作用边界测试（对应 Java SocialServiceTest）。
 * 通过模拟持久化 flush 失败，确保数据库尚未成功时不会提前污染 Redis；
 * Kafka 为可选依赖，本测试刻意不装配它以聚焦提交前边界。
 */
describe("SocialService", () => {
  let executor: ReturnType<typeof createMockExecutor>;
  let redis: ReturnType<typeof createMockRedis>;
  let commentRepository: Record<string, ReturnType<typeof vi.fn>>;
  let noteRepository: {
    findByIdAndStatusAndVisibility: ReturnType<typeof vi.fn>;
  };
  let service: SocialService;

  /** 为每个用例创建全新服务实例，避免 mock 状态和可选 Kafka 依赖在用例间泄漏。 */
  beforeEach(() => {
    executor = createMockExecutor();
    redis = createMockRedis();
    commentRepository = {
      findById: vi.fn(),
      save: vi.fn(),
      findByNoteIdAndParentIdIsNullAndStatusOrderByCreatedAtDesc: vi.fn(),
      findByRootIdAndStatusOrderByCreatedAtAsc: vi.fn(),
      countByNoteIdAndStatus: vi.fn(),
      countByNoteIdInAndStatus: vi.fn(),
    };
    noteRepository = { findByIdAndStatusAndVisibility: vi.fn() };
    service = new SocialService(
      executor as unknown as SqlExecutor,
      redis as unknown as RedisClient,
      commentRepository as unknown as CommentRepository,
      noteRepository as unknown as NoteRepository,
      null as never,
    );
  });

  // 测试点：toggleLike 在数据库 flush 失败时不得产生任何 Redis 副作用。
  // 预置：公开笔记桩 + update 拒绝（"simulated constraint failure"）；
  // 步骤：toggleLike(7, 11) 并捕获异常；
  // 预期：异常原样上抛、sadd/srem/set 均未被调用——防止
  // "数据库失败但缓存显示已点赞"的脏状态。
  it("databaseFailureDoesNotMutateRedisOrPublishSideEffects", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue({
      id: 11,
      status: "APPROVED",
      visibility: "PUBLIC",
    });
    executor.queryForObject.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    executor.update.mockRejectedValue(
      new Error("simulated constraint failure"),
    );

    await expect(service.toggleLike(7, 11)).rejects.toThrow(
      "simulated constraint failure",
    );

    expect(redis.sadd).not.toHaveBeenCalled();
    expect(redis.srem).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  // 测试点：私密/待审/不存在的笔记不能通过 ID 猜测被点赞、评论或读取评论列表。
  // 预置：笔记桩返回 undefined，事务内复核同样为空；
  // 步骤：分别调用 toggleLike/addComment/getComments 并捕获异常；
  // 预期：三者均 404 "Note not found"、事务被开启但无任何写入副作用。
  it("interactionsRejectNotesOutsideThePublicApprovedBoundary", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(undefined);
    // toggleLike 的公开笔记复核已移入事务内（tx.queryForObject 返回空 → 404）。
    executor.queryForObject.mockResolvedValue(undefined);

    await expect(service.toggleLike(7, 11)).rejects.toMatchObject({
      status: 404,
      message: "Note not found",
    });
    await expect(
      service.addComment(7, 11, "hidden", null, null),
    ).rejects.toMatchObject({
      status: 404,
      message: "Note not found",
    });
    await expect(service.getComments(11, 0, 20)).rejects.toMatchObject({
      status: 404,
      message: "Note not found",
    });

    // 复核失败发生在事务内，事务被调用但没有任何写入副作用。
    expect(executor.transaction).toHaveBeenCalled();
    expect(executor.update).not.toHaveBeenCalled();
    expect(commentRepository.save).not.toHaveBeenCalled();
  });

  // 测试点：回复不能把其他笔记的评论挂进当前评论树。
  // 预置：父评论属于 note 12 而请求目标是 note 11；
  // 步骤：addComment(7, 11, "cross-note", 5, 5) 并捕获异常；
  // 预期：400 且消息含 "same note"、save 未被调用（跨笔记挂树被拒）。
  it("repliesMustTargetAVisibleTopLevelCommentOnTheSameNote", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue({
      id: 11,
      status: "APPROVED",
      visibility: "PUBLIC",
    });
    commentRepository.findById.mockResolvedValue({
      id: 5,
      noteId: 12,
      userId: 8,
      status: "VISIBLE",
    });

    await expect(
      service.addComment(7, 11, "cross-note", 5, 5),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("same note"),
    });

    expect(commentRepository.save).not.toHaveBeenCalled();
  });

  // 测试点：advisory lock 键应与 Java long 哈希算法完全一致（BigInt 有符号 64 位序列化）。
  // 预置：公开笔记桩 + 全部查询放行；步骤：toggleLike(7, 11) 后检查第二个查询；
  // 预期：SQL 含 pg_advisory_xact_lock 且参数为 ["3192709386"]。
  it("acquireRelationLock key matches the Java long hash algorithm", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue({
      id: 11,
      status: "APPROVED",
      visibility: "PUBLIC",
    });
    executor.queryForObject.mockResolvedValue(1);
    executor.update.mockResolvedValue(1);

    await service.toggleLike(7, 11);

    // 事务内第一个查询是公开笔记复核，第二个才是 advisory lock。
    const lockCall = executor.queryForObject.mock.calls[1];
    expect(String(lockCall[0]).includes("pg_advisory_xact_lock")).toBe(true);
    expect(lockCall[1]).toEqual(["3192709386"]);
  });
});

function createMockExecutor() {
  const executor = {
    queryForObject: vi.fn(),
    queryForList: vi.fn(),
    queryForMap: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  };
  executor.transaction.mockImplementation(
    async (fn: (tx: SqlExecutor) => Promise<unknown>) =>
      fn(executor as unknown as SqlExecutor),
  );
  return executor;
}

function createMockRedis() {
  return {
    sadd: vi.fn(),
    srem: vi.fn(),
    set: vi.fn(),
  };
}
