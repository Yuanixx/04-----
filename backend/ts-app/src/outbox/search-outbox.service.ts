/**
 * @file search-outbox.service.ts
 * @brief 事务性 outbox：业务事务内落库事件，后台 relay 搬到 Kafka。
 * @description 数据库提交与 Kafka 投递无法原子。此前发布点都是事务提交后 fire-and-forget，
 * 进程在两步之间崩溃会让索引事件永久丢失，只能靠全量重建补救。本服务把事件写进
 * search_outbox（与业务写入同一事务），由轮询 relay 投递，因此「提交成功」即等于
 * 「事件最终一定投递」。投递语义为 at-least-once：超时/重试可能导致重复投递，
 * 消费端回读数据库快照并按固定 _id 写入，天然幂等。
 */
import {
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import type { Transaction } from "kysely";
import { toErrorMessage } from "../common/utils/errors";
import { APP_CONFIG, AppConfig } from "../config/app-config";
import { DB, Db } from "../db/kysely";
import { SQL_EXECUTOR, SqlExecutor } from "../db/sql-executor";
import { KafkaPublisher } from "../kafka/kafka-publisher";

/**
 * 可写入 outbox 的 Kysely 执行器：既接受全局连接池（独立事务外的补写），
 * 也接受业务事务句柄（与业务写入同生共死）。两者都提供 insertInto。
 */
export type OutboxKyselyExecutor = Db | Transaction<DB>;

/** 一条待投递事件的内容：topic + 分区 key + 聚合根 + 事件体。 */
export interface OutboxEvent {
  /** 目标 Kafka topic（note_created / note_status_changed 等）。 */
  topic: string;
  /** Kafka 消息 key：同一笔记必须用相同 key，才能保证事件在分区内按序消费。 */
  messageKey: string;
  /** 聚合根 ID（笔记 ID），供按笔记反查事件轨迹。 */
  aggregateId: number;
  /** 事件体；relay 原样序列化投递，不做字段裁剪。 */
  payload: Record<string, unknown>;
}

/** relay 单轮执行结果，供日志与单测断言。 */
export interface OutboxRelayResult {
  /** 成功投递并标记 PUBLISHED 的条数。 */
  published: number;
  /** 投递失败但未达上限、已按退避改期的条数。 */
  retried: number;
  /** 投递失败且达到上限、已置 FAILED 停止自动重试的条数。 */
  failed: number;
}

/** relay 取件的行结构：列名保持 snake_case，与 SELECT 输出别名一致。 */
interface OutboxRow {
  id: number;
  topic: string;
  message_key: string;
  /** pg 已把 jsonb 解析为 JS 值，relay 不再二次 parse。 */
  payload: unknown;
  attempts: number;
}

/** 退避基数：第 N 次失败后等待 base × 2^(N-1)，上限由 MAX_BACKOFF_MS 截断。 */
const BACKOFF_BASE_MS = 500;
/** 退避上限：再大的退避也不会超过这个值，避免故障恢复后事件迟迟不发。 */
const MAX_BACKOFF_MS = 60_000;
/** 单条投递超时：broker 不可用时 kafkajs 默认重试很久，必须自己截断才能推进队列。 */
const DELIVER_TIMEOUT_MS = 5_000;
/**
 * 单轮 relay 的时间预算：broker 整体不可用时每条都要等超时，整批累积会让一轮长达数分钟，
 * 期间新事件只能干等。到预算就收手，把剩余行留给下一轮（它们本就还在 PENDING）。
 */
const MAX_RELAY_ROUND_MS = 10_000;

/**
 * 索引事件 outbox 的读写 owner：enqueue 在调用方事务内落库，relay 在后台搬运。
 * 所有方法都不吞异常地做数据库写入——落库失败必须让业务事务一起回滚，
 * 否则「业务成功但事件没记下来」正是本服务要消除的缺陷。
 */
@Injectable()
export class SearchOutboxService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  /** 重入保护：上一轮还没跑完（broker 慢）时跳过本轮，避免并发取到同一批行。 */
  private relaying = false;

  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    // 必须显式 @Inject：联合类型在 emitDecoratorMetadata 下退化成 Object，
    // 仅靠类型元数据 Nest 解析不到 provider。
    @Inject(KafkaPublisher) private readonly publisher: KafkaPublisher,
  ) {}

  onModuleInit(): void {
    if (!this.config.outbox.enabled) {
      console.info("[outbox] relay disabled by config, events stay PENDING");
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.outbox.relayIntervalMs);
    // unref：relay 定时器不应阻止进程退出（脚本化启动/测试场景尤其重要）。
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer != null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 在调用方 Kysely 事务中写一条待投递事件。
   * 必须传事务句柄：与业务写入同生同死，回滚时事件也不会残留。
   */
  async enqueue(trx: OutboxKyselyExecutor, event: OutboxEvent): Promise<void> {
    await trx
      .insertInto("search_outbox")
      .values({
        topic: event.topic,
        message_key: event.messageKey,
        aggregate_id: event.aggregateId,
        payload: event.payload,
      })
      .execute();
  }

  /**
   * 在调用方 SqlExecutor 事务中写一条待投递事件（admin 侧用原生 SQL）。
   * 与 {@link enqueue} 语义一致，只是执行器抽象不同。
   */
  async enqueueViaExecutor(
    tx: SqlExecutor,
    event: OutboxEvent,
  ): Promise<void> {
    await tx.update(
      `INSERT INTO search_outbox (topic, message_key, aggregate_id, payload)
       VALUES (?, ?, ?, ?::jsonb)`,
      [
        event.topic,
        event.messageKey,
        event.aggregateId,
        JSON.stringify(event.payload),
      ],
    );
  }

  /** 定时器回调：吞掉本轮异常并告警，绝不让 relay 失败拖垮进程。 */
  private async tick(): Promise<void> {
    if (this.relaying) {
      return;
    }
    this.relaying = true;
    try {
      const result = await this.relayOnce();
      if (result.failed > 0) {
        // 只告警不停机：FAILED 行是人工处理队列，业务链路仍应继续服务。
        console.warn(
          `[outbox] ${result.failed} event(s) exceeded max attempts and were marked FAILED`,
        );
      }
    } catch (err) {
      console.warn("[outbox] relay tick failed:", toErrorMessage(err));
    } finally {
      this.relaying = false;
    }
  }

  /**
   * 取一批到期事件并逐条投递，返回本轮计数。
   *
   * 每条独立处理：某条失败只影响它自己（改期重试或置 FAILED），
   * 不会让同批其它事件一起卡住。
   */
  async relayOnce(): Promise<OutboxRelayResult> {
    const rows = await this.executor.queryForList<OutboxRow>(
      `SELECT id, topic, message_key, payload, attempts
       FROM search_outbox
       WHERE status = 'PENDING' AND available_at <= NOW()
       ORDER BY id
       LIMIT ?`,
      [this.config.outbox.batchSize],
    );
    let published = 0;
    let retried = 0;
    let failed = 0;
    const deadline = Date.now() + MAX_RELAY_ROUND_MS;
    for (const row of rows) {
      // 预算耗尽就停手：剩余行仍是 PENDING，下一轮继续，不会漏投也不会阻塞新事件。
      if (Date.now() >= deadline) {
        console.warn(
          `[outbox] relay round budget exhausted, ${rows.length - published - retried - failed} event(s) deferred`,
        );
        break;
      }
      try {
        await this.withTimeout(
          this.publisher.deliver(row.topic, row.message_key, row.payload),
          DELIVER_TIMEOUT_MS,
        );
        await this.markPublished(row.id);
        published += 1;
      } catch (err) {
        const parked = await this.markFailed(row, err);
        if (parked) {
          failed += 1;
        } else {
          retried += 1;
        }
      }
    }
    return { published, retried, failed };
  }

  /**
   * 标记已投递。带 status='PENDING' 条件：多实例或多轮并发下只有一方能改成 PUBLISHED，
   * 重复投递（at-least-once）由消费端幂等吸收。
   */
  private async markPublished(id: number): Promise<void> {
    await this.executor.update(
      `UPDATE search_outbox
         SET status = 'PUBLISHED', published_at = NOW(), attempts = attempts + 1, last_error = NULL
       WHERE id = ? AND status = 'PENDING'`,
      [id],
    );
  }

  /**
   * 记录一次投递失败：attempts+1，未达上限则按指数退避改期，达到上限置 FAILED。
   * 返回该行是否已被停放（FAILED）。
   */
  private async markFailed(row: OutboxRow, err: unknown): Promise<boolean> {
    const nextAttempts = row.attempts + 1;
    const maxAttempts = this.config.outbox.maxAttempts;
    const delayMs = Math.min(
      BACKOFF_BASE_MS * 2 ** Math.min(nextAttempts - 1, 16),
      MAX_BACKOFF_MS,
    );
    const status = await this.executor.queryForObject<string>(
      `UPDATE search_outbox
          SET attempts = attempts + 1,
              available_at = NOW() + ?::interval,
              last_error = ?,
              status = CASE WHEN attempts + 1 >= ? THEN 'FAILED' ELSE 'PENDING' END
        WHERE id = ?
        RETURNING status`,
      // 退避时长拼成 interval 字面量交给 PG 解析：避免整数 × interval 在参数
      // 类型推断上的歧义（$1 是 unknown，直接参与乘法各版本行为不一致）。
      [`${delayMs} milliseconds`, toErrorMessage(err).slice(0, 2000), maxAttempts, row.id],
    );
    return status === "FAILED";
  }

  /** 给投递加超时：kafkajs 在 broker 不可用时重试时间远超业务可接受范围。 */
  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`outbox deliver timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
  }
}
