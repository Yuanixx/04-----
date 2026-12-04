/**
 * @file social.service.ts
 * @brief 社交领域服务：点赞/评论/关注的业务门禁与事务副作用边界。
 * @description 关键不变量：①公开笔记复核在事务内（私密/待审/不存在一律 404 防枚举）；②数据库 flush 失败时绝不提前污染 Redis（sadd/srem/set 零调用）；③回复必须指向同一笔记的可见顶层评论；④advisory lock 按 social namespace + Java long 哈希串行化并发 toggle。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { acquireRelationLock } from "../../common/utils/relation-lock";
import type { SqlExecutor } from "../../db/sql-executor";
import { SQL_EXECUTOR } from "../../db/sql-executor";
import { KafkaPublisher } from "../../kafka/kafka-publisher";
import { NoteRepository } from "../../note/repository/note.repository";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import type { Comment } from "../domain/comment";
import { CommentRepository } from "../repository/comment.repository";

/**
 * 点赞、关注和评论服务（对应 Java SocialService）。
 * 点赞/关注以 PostgreSQL 为事实源，在事务级 advisory lock 下执行 toggle；数据库提交后才尝试同步
 * Redis 缓存并提交 Kafka 发送。Redis 同步异常会被记录并吞掉；Kafka 未装配时跳过。
 * 评论只写数据库并在提交后发送事件；评论计数由仓库直接查询数据库，不由本服务维护 Redis 计数。
 */
@Injectable()
export class SocialService {
  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly commentRepository: CommentRepository,
    private readonly noteRepository: NoteRepository,
    @Optional()
    @Inject(KafkaPublisher)
    private readonly kafkaPublisher?: KafkaPublisher,
  ) {}

  /**
   * 在事务级 advisory lock 保护下切换点赞关系，复合主键和锁共同防止并发重复写入。
   * 数据库事务提交后计算准确计数；Redis 集合、计数缓存和 like_event 仅在提交后处理。
   *
   * @return 本次变为已点赞（liked=true）或取消点赞（liked=false），以及数据库中的最新计数
   */
  async toggleLike(
    userId: number,
    noteId: number | null,
  ): Promise<{ liked: boolean; count: number }> {
    this.requireIds(userId, noteId);
    const targetNoteId = noteId as number;
    let liked = false;
    let count = 0;
    await this.executor.transaction(async (tx) => {
      await this.requirePublicNoteInTx(tx, targetNoteId);
      await acquireRelationLock(tx, "like", userId, targetNoteId);
      const existed =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM user_like WHERE user_id=? AND note_id=?",
          [userId, targetNoteId],
        )) ?? 0;
      if (existed > 0) {
        await tx.update("DELETE FROM user_like WHERE user_id=? AND note_id=?", [
          userId,
          targetNoteId,
        ]);
        liked = false;
      } else {
        await tx.update(
          "INSERT INTO user_like (user_id, note_id, created_at) VALUES (?, ?, NOW())",
          [userId, targetNoteId],
        );
        liked = true;
      }
      count =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM user_like WHERE note_id=?",
          [targetNoteId],
        )) ?? 0;
    });
    await this.afterCommit(async () => {
      await this.syncLikeCacheAndEvent(userId, targetNoteId, liked, count);
    });
    return { liked, count };
  }

  /** 指定笔记在 PostgreSQL 事实表中的点赞数，不读取 Redis。 */
  async getLikeCount(noteId: number | null): Promise<number> {
    const targetNoteId = noteId as number;
    await this.requirePublicNote(targetNoteId);
    return (
      (await this.executor.queryForObject<number>(
        "SELECT COUNT(*) FROM user_like WHERE note_id=?",
        [targetNoteId],
      )) ?? 0
    );
  }

  /**
   * 切换关注关系；禁止自己关注自己，并以事务级 advisory lock 串行化同一用户对。
   * 提交后尽力更新双方关系集合、计数缓存和 follow_event，缓存异常不回滚已提交数据库。
   */
  async follow(followerId: number, followeeId: number | null): Promise<void> {
    this.requireIds(followerId, followeeId);
    const targetFolloweeId = followeeId as number;
    if (followerId === targetFolloweeId) {
      throw BusinessException.badRequest("Cannot follow yourself");
    }
    let following = false;
    let followingCount = 0;
    let followerCount = 0;
    await this.executor.transaction(async (tx) => {
      await acquireRelationLock(
        tx,
        "follow",
        followerId,
        targetFolloweeId,
      );
      const isFollowing =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM follow WHERE follower_id=? AND followee_id=?",
          [followerId, targetFolloweeId],
        )) ?? 0;
      if (isFollowing > 0) {
        await tx.update(
          "DELETE FROM follow WHERE follower_id=? AND followee_id=?",
          [followerId, targetFolloweeId],
        );
        following = false;
      } else {
        await tx.update(
          "INSERT INTO follow (follower_id, followee_id, created_at) VALUES (?, ?, NOW())",
          [followerId, targetFolloweeId],
        );
        following = true;
      }
      followingCount =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM follow WHERE follower_id=?",
          [followerId],
        )) ?? 0;
      followerCount =
        (await tx.queryForObject<number>(
          "SELECT COUNT(*) FROM follow WHERE followee_id=?",
          [targetFolloweeId],
        )) ?? 0;
    });
    await this.afterCommit(async () => {
      await this.syncFollowCacheAndEvent(
        followerId,
        targetFolloweeId,
        following,
        followingCount,
        followerCount,
      );
    });
  }

  /** 指定用户的粉丝 ID，按关系创建时间倒序。 */
  async getFollowers(userId: number): Promise<number[]> {
    const rows = await this.executor.queryForList<{ follower_id: unknown }>(
      "SELECT follower_id FROM follow WHERE followee_id=? ORDER BY created_at DESC",
      [userId],
    );
    return rows.map((row) => Number(row.follower_id));
  }

  /** 指定用户关注的用户 ID，按关系创建时间倒序。 */
  async getFollowing(userId: number): Promise<number[]> {
    const rows = await this.executor.queryForList<{ followee_id: unknown }>(
      "SELECT followee_id FROM follow WHERE follower_id=? ORDER BY created_at DESC",
      [userId],
    );
    return rows.map((row) => Number(row.followee_id));
  }

  // ── 评论 ──

  /**
   * 新增评论并默认置为 VISIBLE。数据库保存成功后提交 comment_event/add；
   * Kafka 未装配时仅记录警告，返回成功不代表事件已被 broker 持久化。
   */
  async addComment(
    userId: number,
    noteId: number | null,
    content: string | null,
    parentId: number | null,
    rootId: number | null,
  ): Promise<Comment> {
    this.requireIds(userId, noteId);
    const targetNoteId = noteId as number;
    await this.requirePublicNote(targetNoteId);
    if (content == null || content.trim() === "") {
      throw BusinessException.badRequest("Comment content cannot be empty");
    }

    const normalizedRootId = await this.validateReplyTarget(
      targetNoteId,
      parentId,
      rootId,
    );

    const saved = await this.commentRepository.save({
      noteId: targetNoteId,
      userId,
      content,
      parentId,
      rootId: normalizedRootId,
      status: "VISIBLE",
    });

    await this.afterCommit(async () => {
      await this.sendKafka(
        "comment_event",
        String(targetNoteId),
        JSON.stringify({
          userId,
          noteId: targetNoteId,
          commentId: saved.id,
          action: "add",
        }),
      );
    });

    return saved;
  }

  /** 分页读取指定笔记的可见顶层评论；page 为 0 基页码。 */
  async getComments(
    noteId: number | null,
    page: number,
    size: number,
  ): Promise<Comment[]> {
    const targetNoteId = noteId as number;
    await this.requirePublicNote(targetNoteId);
    return this.commentRepository.findByNoteIdAndParentIdIsNullAndStatusOrderByCreatedAtDesc(
      targetNoteId,
      "VISIBLE",
      page,
      size,
    );
  }

  /** 读取指定根评论下的全部可见回复，按创建时间正序返回。 */
  async getReplies(rootCommentId: number): Promise<Comment[]> {
    const root = await this.requireVisibleComment(rootCommentId);
    if (root.parentId != null || root.rootId != null) {
      throw BusinessException.notFound("Comment not found");
    }
    await this.requirePublicNote(root.noteId);
    return this.commentRepository.findByRootIdAndStatusOrderByCreatedAtAsc(
      rootCommentId,
      "VISIBLE",
    );
  }

  /** 将评论状态软删除为 DELETED。仅作者可操作，资源不存在返回 404；已删除时幂等返回且不重发事件。 */
  async deleteComment(userId: number, commentId: number): Promise<void> {
    const comment = await this.commentRepository.findById(commentId);
    if (!comment) {
      throw BusinessException.notFound("Comment not found");
    }
    if (comment.userId !== userId) {
      throw BusinessException.forbidden("Not your comment");
    }
    if (comment.status === "DELETED") {
      return;
    }
    await this.commentRepository.update({ id: commentId });
    await this.afterCommit(async () => {
      await this.sendKafka(
        "comment_event",
        String(comment.noteId),
        JSON.stringify({
          userId,
          noteId: comment.noteId,
          commentId: comment.id,
          action: "remove",
        }),
      );
    });
  }

  /** 指定笔记状态为 VISIBLE 的数据库评论数。 */
  async getCommentCount(noteId: number): Promise<number> {
    return this.commentRepository.countByNoteIdAndStatus(noteId, "VISIBLE");
  }

  // ── 私有辅助 ──

  /** 提交 Kafka 发送但不等待 broker 结果；未装配时降级为日志，不提供重试或 DLQ。 */
  private async sendKafka(
    topic: string,
    key: string,
    payload: string,
  ): Promise<void> {
    if (!this.kafkaPublisher) {
      console.warn(`KafkaTemplate unavailable, skipped event topic=${topic}`);
      return;
    }
    // fire-and-forget：与 Java KafkaTemplate 一致，broker 延迟不计入用户请求耗时。
    void this.kafkaPublisher.send(topic, key, payload);
  }

  /** 提交后同步点赞成员集合和绝对计数；Redis 失败被吞掉，但随后仍尝试发送事件。 */
  private async syncLikeCacheAndEvent(
    userId: number,
    noteId: number,
    liked: boolean,
    count: number,
  ): Promise<void> {
    try {
      const membersKey = "note:" + noteId + ":liked_users";
      if (liked) {
        await this.redis.sadd(membersKey, String(userId));
      } else {
        await this.redis.srem(membersKey, String(userId));
      }
      await this.redis.set("note:" + noteId + ":like_count", String(count));
    } catch (err) {
      console.warn(
        `Failed to synchronize like cache noteId=${noteId}:`,
        toErrorMessage(err),
      );
    }
    await this.sendKafka(
      "like_event",
      String(noteId),
      JSON.stringify({ userId, noteId, action: liked ? "add" : "remove" }),
    );
  }

  /** 提交后同步双向关系集合与双方计数；Redis 写入不是原子操作，失败时可能留下部分更新。 */
  private async syncFollowCacheAndEvent(
    followerId: number,
    followeeId: number,
    following: boolean,
    followingCount: number,
    followerCount: number,
  ): Promise<void> {
    try {
      const followingKey = "user:" + followerId + ":following";
      const followersKey = "user:" + followeeId + ":followers";
      if (following) {
        await this.redis.sadd(followingKey, String(followeeId));
        await this.redis.sadd(followersKey, String(followerId));
      } else {
        await this.redis.srem(followingKey, String(followeeId));
        await this.redis.srem(followersKey, String(followerId));
      }
      await this.redis.set(
        "user:" + followerId + ":following_count",
        String(followingCount),
      );
      await this.redis.set(
        "user:" + followeeId + ":follower_count",
        String(followerCount),
      );
    } catch (err) {
      console.warn(
        `Failed to synchronize follow cache followerId=${followerId}, followeeId=${followeeId}:`,
        toErrorMessage(err),
      );
    }
    await this.sendKafka(
      "follow_event",
      String(followeeId),
      JSON.stringify({
        followerId,
        followeeId,
        action: following ? "add" : "remove",
      }),
    );
  }

  /**
   * 把外部副作用绑定到事务提交之后；事务 resolve 即已提交（Kysely transaction 在回调
   * resolve 后 commit），直接执行回调。回调异常发生在提交之后，不能回滚数据库，与 Java
   * TransactionSynchronization.afterCommit 的日志化处理一致。
   */
  private async afterCommit(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      console.warn(
        "[social] afterCommit side-effect failed:",
        toErrorMessage(err),
      );
    }
  }

  private requireIds(left: number | null, right: number | null): void {
    if (left == null || left <= 0 || right == null || right <= 0) {
      throw BusinessException.badRequest("userId and targetId are required");
    }
  }

  /** 公开社交入口统一隐藏不存在、待审、拒绝和非公开笔记。 */
  private async requirePublicNote(noteId: number | null): Promise<void> {
    if (noteId == null || noteId <= 0) {
      throw BusinessException.notFound("Note not found");
    }
    const note = await this.noteRepository.findByIdAndStatusAndVisibility(
      noteId,
      "APPROVED",
      "PUBLIC",
    );
    if (!note) {
      throw BusinessException.notFound("Note not found");
    }
  }

  /** 事务内复核公开笔记，避免检查与写入之间的 TOCTOU 窗口。 */
  private async requirePublicNoteInTx(
    tx: SqlExecutor,
    noteId: number,
  ): Promise<void> {
    const exists = await tx.queryForObject<number>(
      "SELECT 1 FROM note WHERE id=? AND status='APPROVED' AND visibility='PUBLIC'",
      [noteId],
    );
    if (!exists) {
      throw BusinessException.notFound("Note not found");
    }
  }

  /** 回复只允许挂在同一笔记的可见顶层评论下，rootId 缺失时由服务端推导。 */
  private async validateReplyTarget(
    noteId: number,
    parentId: number | null,
    rootId: number | null,
  ): Promise<number | null> {
    if (parentId == null && rootId == null) {
      return null;
    }
    if (parentId == null) {
      throw BusinessException.badRequest("parentId is required for replies");
    }
    const parent = await this.requireVisibleComment(parentId);
    if (noteId !== parent.noteId) {
      throw BusinessException.badRequest(
        "Reply target must belong to the same note",
      );
    }
    if (parent.parentId != null || parent.rootId != null) {
      throw BusinessException.badRequest(
        "Only two-level comment threads are supported",
      );
    }
    if (rootId != null && rootId !== parentId) {
      throw BusinessException.badRequest(
        "rootId must identify the top-level parent comment",
      );
    }
    return parentId;
  }

  private async requireVisibleComment(
    commentId: number | null,
  ): Promise<Comment> {
    if (commentId == null || commentId <= 0) {
      throw BusinessException.notFound("Comment not found");
    }
    const comment = await this.commentRepository.findById(commentId);
    if (!comment) {
      throw BusinessException.notFound("Comment not found");
    }
    if (comment.status !== "VISIBLE") {
      throw BusinessException.notFound("Comment not found");
    }
    return comment;
  }
}
