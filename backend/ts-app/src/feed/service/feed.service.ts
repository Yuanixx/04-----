/**
 * @file feed.service.ts
 * @brief 信息流核心服务：多源召回→排序→重排→会话快照→游标分页。
 * @description 关键设计：①快照一次构建多次消费，(userId, sessionId) 为幂等键，并发首屏经锁只构建一次；②cursor 是快照内已消费条数（下标语义），条目被可见性过滤后不错位不重复；③元数据 ready 但结果 List 过期时重建完整快照；④页大小契约 [1,50] 先于任何依赖校验。
 */
import { Inject, Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import {
  parseDoubleStrict,
  parseLongStrict,
} from "../../recommend/common/parsers";
import { RankingService } from "../../recommend/ranking/ranking.service";
import { RecallOrchestrator } from "../../recommend/recall/recall-orchestrator";
import type { RerankedNote } from "../../recommend/rerank/rerank.service";
import { RerankService } from "../../recommend/rerank/rerank.service";
import { SeenFilterService } from "../../recommend/seen/seen-filter.service";
import {
  type ClientExposureEvent,
  type ClientExposureResult,
  ExposureLoggerService,
} from "../../recommend/exposure/exposure-logger.service";
import { RecommendationPolicyService } from "../../recommend/policy/recommendation-policy.service";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { FeedItemAssembler } from "./feed-item-assembler";

/** 单条 Feed 展示值对象（对应 Java FeedService.FeedItem）。 */
export interface FeedItem {
  noteId: number;
  score: number;
  title: string | null;
  coverUrl: string | null;
  authorName: string | null;
  authorAvatar: string | null;
  likeCount: number;
  commentCount: number;
  category: string | null;
}

/** Feed 接口响应值对象（对应 Java FeedService.FeedResponse）。 */
export interface FeedResponse {
  items: FeedItem[];
  nextCursor: string | null;
  hasMore: boolean;
  channelCounts: Record<string, number>;
  timing: Record<string, number>;
  /** 生成本页快照的策略号（召回空间|排序契约）；客户端只读，不可回传。 */
  policyVersion: string;
}

/**
 * Feed 服务，编排 Session 校验、召回、排序、重排和稳定快照分页（对应 Java FeedService）。
 * 展示字段批量聚合与最终内容可见性检查由 {@link FeedItemAssembler} 承担。
 * 快照锁使用 per-session Promise 互斥（等价于 Java 的 256 stripes synchronized 锁）。
 */
@Injectable()
export class FeedService {
  private static readonly DEFAULT_PAGE_SIZE = 20;
  private static readonly MAX_PAGE_SIZE = 50;
  private static readonly SESSION_TTL_MINUTES = 30;
  private static readonly SNAPSHOT_LOCK_STRIPES = 256;
  private static readonly RESULTS_READY_FIELD = "resultsReady";
  private static readonly RESULTS_COUNT_FIELD = "resultsCount";
  /** 会话 hash 中记录「快照由哪套策略生成」的字段，曝光行按此打标。 */
  private static readonly POLICY_VERSION_FIELD = "policyVersion";
  /** 单批曝光最多为多少个会话解析策略；正常一批只含一个会话，超出视为异常上报。 */
  private static readonly MAX_POLICY_LOOKUP_SESSIONS = 8;

  /**
   * 每个 session 一条进行中的快照构建 promise（快照锁）。等价于 Java 的
   * SNAPSHOT_LOCK_STRIPES=256 条 synchronized 锁条带：同一 session 同时最多一个构建，
   * 不同 session 互不阻塞；完成后由 finally 删除。
   */
  private readonly snapshotPromises = new Map<
    string,
    Promise<SnapshotMetrics>
  >();

  constructor(
    private readonly recallOrchestrator: RecallOrchestrator,
    private readonly rankingService: RankingService,
    private readonly rerankService: RerankService,
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly feedItemAssembler: FeedItemAssembler,
    private readonly seenFilter: SeenFilterService,
    private readonly exposureLogger: ExposureLoggerService,
    private readonly recommendationPolicy: RecommendationPolicyService,
  ) {}

  /**
   * 创建新的 Redis 会话快照。匿名请求以 ownerId=0 存储；会话 hash 与结果/曝光 key 分开设置 TTL，
   * Redis 不可用时异常直接冒泡，调用方不能获得本地替代 session。
   *
   * @param userId 认证用户 ID，可为 null
   * @return sessionId、绝对过期时间和规范化后的 ownerId
   */
  async createSession(userId: number | null): Promise<{
    sessionId: string;
    expiresAt: number;
    userId: number;
  }> {
    // 匿名浏览用 0，避免 Redis 写入 "null" 字符串
    const ownerId = userId ?? 0;
    const sessionId = randomUUID();
    const expiresAt = Date.now() + FeedService.SESSION_TTL_MINUTES * 60 * 1000;

    const sessionKey = "feed:session:" + sessionId;
    await this.redis.hset(sessionKey, {
      userId: String(ownerId),
      expiresAt: String(expiresAt),
      cursor: "0",
    });
    await this.redis.expire(sessionKey, FeedService.SESSION_TTL_MINUTES * 60);

    return { sessionId, expiresAt, userId: ownerId };
  }

  /**
   * 首次读取为 session 生成并缓存重排结果快照，后续页按十进制 offset cursor 从该快照切片。
   * cursor 不是键集游标；缓存丢失会重建快照，内容状态变化还可能使某页过滤后少于 pageSize。
   *
   * @param userId 当前认证用户 ID；匿名请求为 null，必须与会话 owner 一致
   * @param sessionId {@link #createSession} 返回的会话 ID
   * @param cursor 上一页返回的十进制 offset；null 或空白表示首屏
   * @param pageSize 请求页大小，必须位于 1 到 50
   * @throws BusinessException 会话无效/越权、游标非法或页大小超限时抛出
   */
  async getFeed(
    userId: number | null,
    sessionId: string | null,
    cursor: string | null,
    pageSize: number,
  ): Promise<FeedResponse> {
    const start = Date.now();
    const effectivePageSize = this.normalizePageSize(pageSize);
    await this.assertSessionOwner(sessionId, userId);

    const sid = sessionId as string;
    const offset = this.parseCursor(cursor);
    const sessionKey = "feed:session:" + sid;
    const resultsKey = sessionKey + ":results";
    const metrics = await this.getOrBuildSnapshot(
      userId,
      sid,
      sessionKey,
      resultsKey,
    );

    const window = await this.loadCachedWindow(
      resultsKey,
      offset,
      effectivePageSize + 1,
    );
    const hasMore = window.length > effectivePageSize;
    const page = window.slice(0, effectivePageSize);

    const items = await this.feedItemAssembler.assemble(page);
    await this.markSeen(sid, userId, items);
    // 策略号在快照构建时写入会话；这里只读，保证 PAGE/CLIENT 两种曝光口径一致。
    const policyVersion =
      (await this.redis.hget(sessionKey, FeedService.POLICY_VERSION_FIELD)) ??
      "";
    // 曝光事实独立于已看过滤：写入 experiment/bucket 供离线 A/B 分析，失败只告警。
    await this.exposureLogger.logPage(
      userId,
      sid,
      items.map((item) => item.noteId),
      policyVersion,
    );

    const nextCursor = hasMore ? String(offset + page.length) : null;
    const totalTime = Date.now() - start;

    return {
      items,
      nextCursor,
      hasMore,
      channelCounts: Object.fromEntries(metrics.channelCounts),
      timing: metrics.toTiming(totalTime),
      policyVersion,
    };
  }

  /**
   * 上报一批客户端可视曝光。
   *
   * <p>策略号由服务端在快照构建时写入会话 hash，客户端无法自报；会话过期时仍保留曝光
   * 事实，但策略号为空串。会话存在且属于其他用户的事件直接拒绝，避免把曝光事实挂到
   * 别人的会话上；单批超过 {@link MAX_POLICY_LOOKUP_SESSIONS} 个会话的部分同样拒绝
   * （正常一批只来自一个会话，多会话是异常上报）。
   *
   * @param userId 当前登录用户 ID（端点已要求登录）
   * @param events 客户端上报的曝光事件
   * @returns accepted/duplicate/rejected 计数；rejected 含会话归属不符的事件
   */
  async reportExposures(
    userId: number,
    events: readonly ClientExposureEvent[],
  ): Promise<ClientExposureResult> {
    const policyBySession = new Map<string, string>();
    const rejectedSessions = new Set<string>();
    const sessionIds = Array.from(
      new Set(events.map((event) => event.sessionId)),
    );
    for (let index = 0; index < sessionIds.length; index++) {
      const sessionId = sessionIds[index];
      // 守卫仅为满足 noUncheckedIndexedAccess。
      if (sessionId == null) continue;
      if (index >= FeedService.MAX_POLICY_LOOKUP_SESSIONS) {
        rejectedSessions.add(sessionId);
        continue;
      }
      try {
        const [ownerRaw, policyRaw] = await this.redis.hmget(
          "feed:session:" + sessionId,
          "userId",
          FeedService.POLICY_VERSION_FIELD,
        );
        if (
          ownerRaw != null &&
          ownerRaw !== "0" &&
          ownerRaw !== String(userId)
        ) {
          rejectedSessions.add(sessionId);
          continue;
        }
        if (policyRaw != null && policyRaw !== "") {
          policyBySession.set(sessionId, policyRaw);
        }
      } catch (err) {
        // 会话读取失败只是失去策略标签，不能因此丢弃真实的曝光事实。
        console.warn(
          "[feed] session policy lookup failed: " + toErrorMessage(err),
        );
      }
    }

    const accepted: ClientExposureEvent[] = [];
    let rejectedBySession = 0;
    for (const event of events) {
      if (rejectedSessions.has(event.sessionId)) {
        rejectedBySession++;
        continue;
      }
      accepted.push(event);
    }
    const result = await this.exposureLogger.logClientEvents(
      userId,
      accepted,
      policyBySession,
    );
    result.rejected += rejectedBySession;
    return result;
  }

  /** 校验调用方页大小，显式越过 1 到 50 的边界直接拒绝。 */
  private normalizePageSize(pageSize: number): number {
    if (
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > FeedService.MAX_PAGE_SIZE
    ) {
      throw BusinessException.badRequest(
        "pageSize must be between 1 and " + FeedService.MAX_PAGE_SIZE,
      );
    }
    return pageSize;
  }

  /** 返回已有稳定快照，或在结果 List 早于 Session 元数据过期时重建完整推荐链。 */
  private async getOrBuildSnapshot(
    userId: number | null,
    sessionId: string,
    sessionKey: string,
    resultsKey: string,
  ): Promise<SnapshotMetrics> {
    const existing = await this.loadSnapshotIfReady(sessionKey, resultsKey);
    if (existing != null) {
      return existing;
    }
    // Java 的 synchronized(snapshotLock) 语义由 per-session Promise 互斥等价实现：
    // 已有进行中的构建则等待其完成并返回缓存指标，否则创建并登记新的构建 promise。
    const pending = this.snapshotPromises.get(sessionId);
    if (pending != null) {
      await pending;
      return SnapshotMetrics.cached();
    }
    const building = this.buildSnapshot(
      userId,
      sessionId,
      sessionKey,
      resultsKey,
    ).finally(() => {
      this.snapshotPromises.delete(sessionId);
    });
    this.snapshotPromises.set(sessionId, building);
    return building;
  }

  /** 检查已发布快照；元数据与结果 List 不一致时返回 null 触发锁内重建。 */
  private async loadSnapshotIfReady(
    sessionKey: string,
    resultsKey: string,
  ): Promise<SnapshotMetrics | null> {
    const ready = await this.redis.hget(
      sessionKey,
      FeedService.RESULTS_READY_FIELD,
    );
    const expectedCount = this.parseLong(
      await this.redis.hget(sessionKey, FeedService.RESULTS_COUNT_FIELD),
      0,
    );
    let readyValue = ready;
    if (
      String(readyValue) === "true" &&
      expectedCount > 0 &&
      !(await this.redis.exists(resultsKey))
    ) {
      // Session 访问会续期，但旧版本结果 key 可能已单独过期；此时不能把缓存缺失当成空推荐。
      readyValue = "false";
    }
    if (String(readyValue) === "true") {
      return SnapshotMetrics.cached();
    }
    return null;
  }

  /** 执行召回、排序、重排并在所有阶段成功后发布 ready 元数据。 */
  private async buildSnapshot(
    userId: number | null,
    sessionId: string,
    sessionKey: string,
    resultsKey: string,
  ): Promise<SnapshotMetrics> {
    const recallStart = Date.now();
    const candidateSet = await this.recallOrchestrator.execute(
      userId,
      sessionId,
    );
    const candidates = candidateSet.results();
    const recallTime = Date.now() - recallStart;

    const rankStart = Date.now();
    const ranked = await this.rankingService.rank(userId, candidates);
    const rankTime = Date.now() - rankStart;

    const rerankStart = Date.now();
    const reranked = await this.rerankService.rerank(
      ranked,
      userId,
      sessionId,
      ranked.length,
    );
    const rerankTime = Date.now() - rerankStart;

    await this.cacheRankedResults(resultsKey, reranked);
    // 策略号在快照内解析一次：同一会话的多页曝光共享同一口径，刷新重建时才更新。
    const policyVersion = await this.recommendationPolicy.current();
    await this.redis.hset(sessionKey, {
      [FeedService.RESULTS_READY_FIELD]: "true",
      [FeedService.RESULTS_COUNT_FIELD]: String(reranked.length),
      [FeedService.POLICY_VERSION_FIELD]: policyVersion,
    });
    await this.redis.expire(sessionKey, FeedService.SESSION_TTL_MINUTES * 60);
    return new SnapshotMetrics(
      candidateSet.channelCounts,
      recallTime,
      rankTime,
      rerankTime,
    );
  }

  /**
   * 校验会话归属后删除曝光集合、结果列表和 ready 元数据，再从 offset=0 重新执行召回到重排。
   * 删除操作不是事务，期间并发请求可能观察到空结果；保留 sessionId 以维持埋点关联。
   */
  async refreshFeed(
    userId: number | null,
    sessionId: string | null,
  ): Promise<FeedResponse> {
    await this.assertSessionOwner(sessionId, userId);
    const sid = sessionId as string;
    // 等任何进行中的快照构建完成后再删除，避免构建与删除交错（对应 Java synchronized）。
    const pending = this.snapshotPromises.get(sid);
    if (pending != null) {
      await pending;
    }
    const seenKey = "feed:session:" + sid + ":seen";
    const resultsKey = "feed:session:" + sid + ":results";
    await this.redis.del(seenKey);
    await this.redis.del(resultsKey);
    await this.redis.hdel(
      "feed:session:" + sid,
      FeedService.RESULTS_READY_FIELD,
      FeedService.RESULTS_COUNT_FIELD,
    );
    return this.getFeed(userId, sid, null, FeedService.DEFAULT_PAGE_SIZE);
  }

  /**
   * 读取 Redis hash 判断 session 是否存在且逻辑过期时间仍在未来。本方法只观测，不续期，也不校验
   * 请求主体是否为 owner；返回的 userId 仅供客户端诊断，不能作为认证依据。
   */
  async getSessionStatus(sessionId: string): Promise<Record<string, unknown>> {
    const sessionKey = "feed:session:" + sessionId;
    const sessionData = await this.redis.hgetall(sessionKey);
    if (sessionData == null || Object.keys(sessionData).length === 0) {
      return { valid: false, reason: "Session not found" };
    }
    const expiresAt = this.parseLong(sessionData["expiresAt"] ?? "0", 0);
    const valid = expiresAt > Date.now();
    return { valid, expiresAt, userId: sessionData["userId"] };
  }

  /** 校验 session 归属：匿名 session 仅允许匿名请求，登录用户不能冒用他人 session。 */
  private async assertSessionOwner(
    sessionId: string | null,
    userId: number | null,
  ): Promise<void> {
    if (sessionId == null || sessionId.trim() === "") {
      throw BusinessException.badRequest("sessionId is required");
    }
    const sessionKey = "feed:session:" + sessionId;
    const owner = await this.redis.hget(sessionKey, "userId");
    if (owner == null) {
      throw BusinessException.notFound("Feed session not found or expired");
    }
    let ownerId: number;
    try {
      ownerId = parseLongStrict(String(owner));
    } catch {
      throw BusinessException.badRequest("Invalid feed session");
    }
    const requestUserId = userId ?? 0;
    if (ownerId !== requestUserId) {
      throw BusinessException.forbidden(
        "Feed session does not belong to current user",
      );
    }
    const refreshedExpiresAt =
      Date.now() + FeedService.SESSION_TTL_MINUTES * 60_000;
    await this.redis.hset(sessionKey, {
      expiresAt: String(refreshedExpiresAt),
    });
    await this.redis.expire(sessionKey, FeedService.SESSION_TTL_MINUTES * 60);
    await this.redis.expire(
      sessionKey + ":results",
      FeedService.SESSION_TTL_MINUTES * 60,
    );
  }

  /** 记录本页曝光到 session seen + 用户级已看存储，供重排去重。 */
  private async markSeen(
    sessionId: string,
    userId: number | null,
    items: FeedItem[],
  ): Promise<void> {
    if (items == null || items.length === 0) {
      return;
    }
    const seenKey = "feed:session:" + sessionId + ":seen";
    const noteIds = items.map((item) => item.noteId);
    if (noteIds.length > 0) {
      // 会话内已看是精确 Set，负责同一 session 的翻页去重（30 分钟随会话过期）。
      await this.redis.sadd(seenKey, ...noteIds.map((id) => String(id)));
      await this.redis.expire(seenKey, FeedService.SESSION_TTL_MINUTES * 60);
      // 用户级已看交给 SeenFilterService：精确 Set 48h + 可用时的布隆过滤器长期记忆。
      if (userId != null && userId > 0) {
        await this.seenFilter.markSeen(userId, noteIds);
      }
    }
  }

  /** 将十进制 offset 游标解析为非负整数；空游标代表首屏，格式或负值直接返回 400。 */
  private parseCursor(cursor: string | null): number {
    if (cursor == null || cursor.trim() === "") {
      return 0;
    }
    let offset: number;
    try {
      offset = parseLongStrict(cursor);
    } catch {
      throw BusinessException.badRequest("Invalid feed cursor");
    }
    if (offset < 0) {
      throw BusinessException.badRequest("cursor must not be negative");
    }
    return offset;
  }

  /** 用重排快照覆盖 Redis List，并设置 30 分钟 TTL；空结果只删除旧快照而不写入元素。 */
  private async cacheRankedResults(
    resultsKey: string,
    reranked: RerankedNote[],
  ): Promise<void> {
    await this.redis.del(resultsKey);
    if (reranked != null && reranked.length > 0) {
      // noteId 为 null 的条目无法编码为 noteId|score，直接跳过，避免写入 "null|score" 脏数据。
      const encoded = reranked
        .filter((note) => note.noteId != null)
        .map((note) => note.noteId + "|" + note.score);
      if (encoded.length > 0) {
        await this.redis.rpush(resultsKey, ...encoded);
        await this.redis.expire(
          resultsKey,
          FeedService.SESSION_TTL_MINUTES * 60,
        );
      }
    }
  }

  /** 按 offset/limit 切片读取快照并解析 noteId|score；格式损坏的条目跳过并记录警告。 */
  private async loadCachedWindow(
    resultsKey: string,
    offset: number,
    limit: number,
  ): Promise<RerankedNote[]> {
    const encoded = await this.redis.lrange(
      resultsKey,
      offset,
      offset + limit - 1,
    );
    if (encoded == null || encoded.length === 0) {
      return [];
    }
    const parsedEntries: RerankedNote[] = [];
    for (const entry of encoded) {
      const parts = entry.split("|", 2);
      if (parts.length !== 2) {
        continue;
      }
      try {
        const noteIdRaw = parts[0];
        const scoreRaw = parts[1];
        // parts.length===2 已保证两段存在，守卫仅为满足 noUncheckedIndexedAccess。
        if (noteIdRaw == null || scoreRaw == null) {
          continue;
        }
        parsedEntries.push({
          noteId: parseLongStrict(noteIdRaw),
          score: parseDoubleStrict(scoreRaw),
          meta: {},
        });
      } catch {
        console.warn("Ignored malformed cached feed entry: " + entry);
      }
    }
    return parsedEntries;
  }

  /** 解析 Redis hash 中的计数元数据；非数字或缺失时返回调用方给定的 fallback。 */
  private parseLong(value: unknown, fallback: number): number {
    if (value == null) {
      return fallback;
    }
    try {
      return parseLongStrict(String(value));
    } catch {
      return fallback;
    }
  }
}

/** 单次快照读取或构建的通道统计与阶段耗时；缓存命中时三个阶段耗时均为 0。 */
class SnapshotMetrics {
  constructor(
    public readonly channelCounts: Map<string, number>,
    public readonly recallTime: number,
    public readonly rankTime: number,
    public readonly rerankTime: number,
  ) {}

  static cached(): SnapshotMetrics {
    return new SnapshotMetrics(new Map(), 0, 0, 0);
  }

  toTiming(totalTime: number): Record<string, number> {
    return {
      recall: this.recallTime,
      rank: this.rankTime,
      rerank: this.rerankTime,
      total: totalTime,
    };
  }
}
