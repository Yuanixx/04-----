/**
 * @file recall-channel.ts
 * @brief 召回通道抽象接口与 RecallResult/CandidateSet 类型。
 * @description 定义 channelId()/recall(ctx) 契约与候选集容器；CandidateSet 持有去重前结果与 channelCounts 观测数据，供编排器归一化与通道健康监控。
 */
/**
 * 召回通道契约（对应 Java RecallChannel）。
 * Java 实现通过 @Async("recallExecutor") 返回 CompletableFuture；TypeScript 单线程事件循环
 * 直接返回 Promise，由 RecallOrchestrator 并发等待和限时。
 */

/** 单路召回的只读上下文，携带用户、Feed session 与通道候选上限。匿名用户允许 userId 为 null。 */
export interface RecallContext {
  userId: number | null;
  sessionId: string;
  maxCandidates: number;
}

/** 单条路内候选，保留笔记 ID、来源通道、尚未跨路归一化的分数，以及关注作者标记。 */
export interface RecallResult {
  noteId: number | null;
  channelId: string;
  score: number;
  /** true 表示作者在用户关注列表内；由 follow 通道标记，跨路去重时按「或」合并。 */
  inNetwork?: boolean;
}

/** 召回通道契约。 */
export interface RecallChannel {
  /** 这一路的逻辑名，比如 "vector" / "hot" / "follow"，用于配置开关、超时和日志统计。 */
  channelId(): string;

  /**
   * 执行召回，返回这一路拿到的候选笔记列表（noteId + 分数）。分数是路内相对分，
   * 跨路比较由编排器统一归一化；异常完成的调用由编排器记为零候选。
   */
  recall(ctx: RecallContext): Promise<RecallResult[]>;
}

/**
 * 对 Promise 施加毫秒超时（对应 Java CompletableFuture.orTimeout）。
 * 超时以拒绝结束调用，原始 Promise 的最终结果被忽略。
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("timed out after " + timeoutMs + "ms")),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
