/**
 * @file behavior-event-processor.ts
 * @brief 行为事件处理器：把原始 Kafka 消息路由到对应业务处理分支。
 * @description 按 topic 分发到 consumer 的具体 on* 方法；解析失败或未知 topic 统一走 DLQ 路径。作为 bridge 与 consumer 之间的薄适配层，保持两者各自可测。
 */
import type { SqlExecutor } from "../db/sql-executor";
import type { NoteTagRepository } from "../note/repository/note-tag.repository";
import type { VectorIndexService } from "../recommend/embedding/vector-index.service";
import { BehaviorEventPayload } from "./behavior-event-payload";
import { BehaviorStateProjector } from "./behavior-state-projector";

/**
 * 行为事件投影编排器（对应 Java BehaviorEventProcessor）。
 *
 * ①职责：把监听入口已解析校验的行为事件编排为三类投影——Redis 用户状态
 * （笔记统计/热度分/兴趣标签/最近行为/冷启动分层）、PostgreSQL 行为事实表、向量索引。
 * ②分层位置：behavior 模块领域服务层；上承 Kafka 监听入口 BehaviorEventConsumer，
 * 下接 BehaviorStateProjector 与 SqlExecutor，自身不感知 Kafka 协议细节。
 * ③上下游协作：上游为消费组 recsys-behavior 订阅的 9 个行为 topic
 * （like/follow/exposure/note_created/comment/collect/share/dwell/note_status_changed）；
 * 失败消息由监听入口写入 behavior_dlq，本类只负责抛错，不直接触达 DLQ。
 * ④关键设计决策/不变量：跨 Redis/PG/向量索引无分布式事务且无事件 ID 去重，
 * 任一投影失败立即向上传播（不内部重试非幂等 increment），由监听入口先落 DLQ
 * 再确认 offset；remove 类事件仅回退计数，不写事实表（与 Java 基线一致）。
 * ⑤约束：入参必须是 parse() 产出的已校验 payload；本类不得吞异常、不得自行 ack。
 */
export class BehaviorEventProcessor {
  private static readonly INELIGIBLE_NOTE_STATUSES = new Set([
    "PENDING",
    "REJECTED",
    "DELETED",
  ]);

  constructor(
    private readonly stateProjector: BehaviorStateProjector,
    private readonly executor: SqlExecutor,
    private readonly vectorIndexService: VectorIndexService,
    private readonly noteTagRepository: NoteTagRepository,
  ) {}

  /**
   * 投影点赞事件（topic like_event）。
   * 契约：add/remove 都回退点赞计数与热度分；仅 add 追加兴趣衰减、最近行为、
   * 事实表落库与冷启动分层重估。字段非法时抛错，由监听入口走 DLQ 门控。
   */
  async projectLike(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 必须为正整数，action 归一化为 add/remove，非法即抛错。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    const added = event.requiredAction() === "add";
    // remove 同样执行 -1 回退，保证取消点赞后统计与热度分不虚高。
    await this.stateProjector.updateLikeStats(noteId, added ? 1 : -1);

    if (added) {
      // 仅正向点赞强化画像：先衰减既有兴趣分，再叠加当前笔记标签。
      await this.stateProjector.decayAndUpdateUserTags(userId, noteId);
      await this.stateProjector.addToRecentActions(userId, noteId);
      // 正向行为才落事实表作训练样本；写入失败向上传播，触发 DLQ 门控。
      await this.persistBehaviorEvent(userId, noteId, "like", 0);
      // 互动后重估冷启动分层（尽力而为路径，内部失败不影响本次投影结果）。
      await this.stateProjector.updateColdStartTier(noteId);
    }
  }

  /**
   * 投影关注事件（topic follow_event）。
   * 契约：维护关注者/被关注者双向 Redis 集合，add 建立、remove 解除；
   * 关注关系不落事实表（与 Java 基线一致）。
   */
  async projectFollow(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：双方 ID 必须为正整数，action 归一化决定建立或解除关系。
    const followerId = event.requiredLong("followerId");
    const followeeId = event.requiredLong("followeeId");
    const added = event.requiredAction() === "add";
    await this.stateProjector.updateFollowState(followerId, followeeId, added);
  }

  /**
   * 投影曝光事件（topic exposure_event）。
   * 契约：无论是否点击都累计曝光统计并落事实表；点击额外进入最近行为并
   * 重估冷启动分层。clicked 必须是严格布尔，弱真值在边界即拒绝。
   */
  async projectExposure(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 为正整数；clicked 拒绝 "true"/1 等弱真值写法。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    const clicked = event.requiredBoolean("clicked");
    await this.stateProjector.recordExposure(userId, noteId, clicked);

    // 每次真实曝光都落事实表；未点击曝光是观测负样本，不构造未曝光负样本。
    await this.persistBehaviorEvent(
      userId,
      noteId,
      clicked ? "click" : "view",
      0,
    );
    if (clicked) {
      // 点击是显式兴趣信号：追加最近行为并重估冷启动分层（均为尽力而为路径）。
      await this.stateProjector.addToRecentActions(userId, noteId);
      await this.stateProjector.updateColdStartTier(noteId);
    }
  }

  /**
   * 投影笔记创建事件（topic note_created）。
   * 契约：初始化全零统计哈希；仅 APPROVED 笔记进入冷启动 tier1 并获得初始热度分。
   */
  async projectNoteCreated(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：noteId 为正整数，status 归一化为大写枚举，非法值抛错进 DLQ。
    const noteId = event.requiredLong("noteId");
    const status = event.requiredNoteStatus();
    await this.stateProjector.initializeNoteStats(
      noteId,
      status === "APPROVED",
    );
  }

  /**
   * 投影评论事件（topic comment_event）。
   * 契约：add/remove 都调整评论计数与热度分；仅 add 追加最近行为、
   * 落事实表并重估冷启动分层。
   */
  async projectComment(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 为正整数，action 归一化为 add/remove。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    const added = event.requiredAction() === "add";
    // 删除评论同样 -1 回退，保持计数与热度分和实际内容一致。
    await this.stateProjector.updateCommentStats(noteId, added ? 1 : -1);

    if (added) {
      await this.stateProjector.addToRecentActions(userId, noteId);
      // 新增评论才落事实表；失败向上传播，由监听入口执行 DLQ 门控。
      await this.persistBehaviorEvent(userId, noteId, "comment", 0);
      await this.stateProjector.updateColdStartTier(noteId);
    }
  }

  /**
   * 投影收藏事件（topic collect_event）。
   * 契约：add/remove 都调整收藏计数，但热度分仅在 add 时加权（hot-score-v1 口径）；
   * 仅 add 强化兴趣画像、落事实表并重估冷启动分层。
   */
  async projectCollect(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 为正整数，action 归一化为 add/remove。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    const added = event.requiredAction() === "add";
    // 第三个实参控制热度分是否加权：取消收藏不扣热度分（契约 hot-score-v1）。
    await this.stateProjector.updateCollectStats(noteId, added ? 1 : -1, added);

    if (added) {
      await this.stateProjector.decayAndUpdateUserTags(userId, noteId);
      await this.stateProjector.addToRecentActions(userId, noteId);
      // 收藏是强意图信号，落事实表供训练；失败向上传播进 DLQ 门控。
      await this.persistBehaviorEvent(userId, noteId, "collect", 0);
      await this.stateProjector.updateColdStartTier(noteId);
    }
  }

  /**
   * 投影分享事件（topic share_event）。
   * 契约：分享无取消语义，始终累加计数与热度分、追加最近行为、
   * 落事实表并重估冷启动分层。
   */
  async projectShare(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 为正整数；分享事件不含 action，无需方向判断。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    await this.stateProjector.recordShare(noteId);
    await this.stateProjector.addToRecentActions(userId, noteId);
    // 分享即强传播信号，直接落事实表；失败向上传播进 DLQ 门控。
    await this.persistBehaviorEvent(userId, noteId, "share", 0);
    await this.stateProjector.updateColdStartTier(noteId);
  }

  /**
   * 投影停留事件（topic dwell_event）。
   * 契约：毫秒截断为整秒后累计总停留；满 3 秒才计入最近行为画像；
   * 任何时长（含 0 秒）都落事实表，保留原始停留分布。
   */
  async projectDwell(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：userId/noteId 为正整数，dwellMs 为非负整数并向零截断成整秒。
    const userId = event.requiredLong("userId");
    const noteId = event.requiredLong("noteId");
    const dwellSeconds = Math.trunc(
      event.requiredNonNegativeLong("dwellMs") / 1000,
    );
    // 不足 1 秒的停留不累计 total_dwell，过滤亚秒级噪声。
    if (dwellSeconds > 0) {
      await this.stateProjector.recordDwell(noteId, dwellSeconds);
    }
    // 停留满 3 秒视为有效阅读，才计入最近行为画像（对应 Java DWELL_QUALIFIED_SECONDS=3）。
    if (dwellSeconds >= 3) {
      await this.stateProjector.addToRecentActions(userId, noteId);
    }
    // 全量停留事实落库（含 0 秒）；失败向上传播进 DLQ 门控。
    await this.persistBehaviorEvent(userId, noteId, "dwell", dwellSeconds);
  }

  /**
   * 投影笔记状态变更事件（topic note_status_changed）。
   * 契约：APPROVED 上架候选池并写向量索引；PENDING/REJECTED/DELETED
   * 下架候选池并删向量，保证 Feed 只出现合规笔记。
   */
  async projectNoteStatus(event: BehaviorEventPayload): Promise<void> {
    // 字段校验：noteId 为正整数，status 为合法大写枚举，非法值抛错进 DLQ。
    const noteId = event.requiredLong("noteId");
    const status = event.requiredNoteStatus();
    if (status === "APPROVED") {
      await this.approveNote(noteId, event.get("categoryId"));
    } else if (BehaviorEventProcessor.INELIGIBLE_NOTE_STATUSES.has(status)) {
      await this.makeNoteIneligible(noteId);
    }
  }

  /**
   * 审核通过后的上架后处理：以持久层标签生成确定性向量写入索引，再登记候选池。
   * 任一步失败统一包装为带 noteId 的错误向上传播，交由 DLQ 门控补偿。
   */
  private async approveNote(
    noteId: number,
    categoryId: unknown,
  ): Promise<void> {
    try {
      // 标签取自持久层事实源，与 noteId 共同生成确定性 embedding（可重放、跨语言一致）。
      const tags = await this.noteTagRepository.findTagsByNoteId(noteId);
      const embedding = this.vectorIndexService.generateDeterministicEmbedding(
        noteId,
        new Set(tags),
      );
      await this.vectorIndexService.writeNoteEmbedding(noteId, embedding);
      // 向量就绪后再上架候选池，避免召回命中却取不到向量的空窗。
      await this.stateProjector.addApprovedNote(noteId, categoryId);
    } catch (e) {
      // 包装原始异常并携带 noteId 便于 DLQ 排查；不吞错，交回监听入口门控。
      throw new Error("note APPROVED post-processing failed noteId=" + noteId, {
        cause: e,
      });
    }
  }

  /**
   * 下架处理：清除 Redis 全部候选池成员资格，再删除 PG 向量行。
   * 两步间无事务；先清 Redis 保证 Feed 资格立即失效，向量删除失败走 DLQ 补偿。
   */
  private async makeNoteIneligible(noteId: number): Promise<void> {
    // Redis 候选池先清除，数据库状态仍是 Feed 资格判断的最终防线。
    await this.stateProjector.removeIneligibleNote(noteId);
    try {
      await this.executor.update(
        "DELETE FROM note_embedding WHERE note_id = ?",
        [noteId],
      );
    } catch (e) {
      // 删除失败包装 noteId 后向上传播，由 DLQ 记录待补偿；不影响已完成的候选池清除。
      throw new Error(
        "Failed to remove embedding for ineligible note " + noteId,
        { cause: e },
      );
    }
  }

  /**
   * 行为事实统一落库出口（event_type 区分 like/click/view/comment/collect/share/dwell）。
   * PostgreSQL 写入失败必须向外传播，由监听入口执行 DLQ 门控，不能确认缺失事实的消息。
   */
  private async persistBehaviorEvent(
    userId: number,
    noteId: number,
    eventType: string,
    dwellSeconds: number,
  ): Promise<void> {
    // watch_time 与 dwell_time 冗余写入同一秒数，列结构沿用 Java 基线；时间戳取投影时刻。
    await this.executor.update(
      "INSERT INTO behavior_event (user_id, note_id, event_type, watch_time, dwell_time, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
      [userId, noteId, eventType, dwellSeconds, dwellSeconds, new Date()],
    );
  }
}
