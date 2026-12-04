/**
 * @file seen-filter.service.ts
 * @brief 已看过滤：优先 RedisBloom 近似集合，模块不可用时回退精确 Set。
 * @description 曝光写入同时维护两类存储：`user:{id}:read_notes` 精确 Set（48h TTL，行为投影器与既有查询的事实源）与 `user:{id}:seen_bloom` 布隆过滤器（跨设备长期记忆）。判断"是否看过"取两者并集；布隆过滤器只在能确认存在时贡献 true，任何命令异常都按"未看过"处理，不会误伤未曝光的笔记。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";

/**
 * Redis 原生命令入口。ioredis 的 `call` 未列入所有版本的声明文件，
 * 这里用最小结构类型隔离，避免为了调用 Blooms 命令引入 any 或版本耦合。
 */
interface RawCommandClient {
  call(command: string, ...args: string[]): Promise<unknown>;
}

/** 精确 Set 的键后缀，与行为状态投影器共读同一键。 */
const EXACT_KEY_SUFFIX = ":read_notes";

/** 布隆过滤器键后缀；与精确 Set 分开命名，便于独立观察与清理。 */
const BLOOM_KEY_SUFFIX = ":seen_bloom";

/** 精确 Set 的保留窗口（小时）：48 小时后同一笔记允许再次进入推荐（与 Java 基线一致）。 */
const EXACT_TTL_SECONDS = 48 * 3600;

/** 布隆过滤器误判率与容量：10 万条容量对应约 1.2MB，单用户量级足够。 */
const BLOOM_ERROR_RATE = "0.001";
const BLOOM_CAPACITY = "100000";

/** 能力探测用的占位键，避免为了探测污染真实用户的过滤器。 */
const PROBE_KEY = "feed:seen:probe";

/** 能力探测结果的有效期：模块后续装上或连接恢复后最多 60 秒即可生效。 */
const PROBE_INTERVAL_MS = 60_000;

/** 单批原生命令的并发上限，避免一次曝光写入把连接队列打满。 */
const COMMAND_CHUNK = 64;

/**
 * 已看过滤器。对外只暴露"标记曝光"和"筛出已看"两个动作，
 * 调用方不感知底层是布隆过滤器还是精确 Set。
 */
@Injectable()
export class SeenFilterService {
  /** 上一次能力探测结论；null 表示本进程尚未探测。 */
  private bloomSupported: boolean | null = null;

  /** 下一次允许重新探测的时间戳；用于让降级不是永久性的。 */
  private nextProbeAt = 0;

  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  /**
   * 记录一批曝光笔记。
   *
   * <p>精确 Set 在任何模式下都会写入，保证行为投影器、48 小时窗口和既有读取方不被破坏；
   * 布隆过滤器可用时额外写入，使"看过"记忆不再受 48 小时 TTL 限制。
   * 匿名用户（userId 为 null 或非正数）没有跨会话身份，直接返回。
   */
  async markSeen(userId: number | null, noteIds: readonly number[]): Promise<void> {
    if (userId == null || userId <= 0 || noteIds.length === 0) return;
    const ids = noteIds.map((id) => String(id));
    const exactKey = "user:" + userId + EXACT_KEY_SUFFIX;
    await this.writeExact(exactKey, ids);
    if (!(await this.ensureFilter(userId))) return;
    await this.writeBloom(userId, ids);
  }

  /**
   * 返回 {@code noteIds} 中已被该用户看过的子集。
   *
   * <p>先读精确 Set（权威事实源），再用布隆过滤器补充长期记忆。布隆过滤器只会产生
   * 假阳性而不会漏判，因此"存在"可以直接采信；命令失败时该笔记按未看过处理。
   */
  async readSeenSubset(
    userId: number | null,
    noteIds: readonly number[],
  ): Promise<Set<number>> {
    const seen = new Set<number>();
    if (userId == null || userId <= 0 || noteIds.length === 0) return seen;

    // 候选集合先转 Set，避免"精确 Set 上千条 × 候选数百条"的重复线性扫描。
    const candidates = new Set(noteIds);
    for (const id of await this.readExact(userId)) {
      if (candidates.has(id)) seen.add(id);
    }
    if (!(await this.ensureFilter(userId))) return seen;

    const pending = noteIds.filter((id) => !seen.has(id));
    const bloomKey = this.bloomKey(userId);
    for (const chunk of chunked(pending, COMMAND_CHUNK)) {
      const answers = await Promise.all(
        chunk.map((id) => this.bloomExists(bloomKey, id)),
      );
      for (let index = 0; index < chunk.length; index++) {
        const noteId = chunk[index];
        // index < chunk.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
        if (noteId != null && answers[index] === true) seen.add(noteId);
      }
    }
    return seen;
  }

  /** 暴露当前能力探测结论，供健康检查与测试断言降级路径是否生效。 */
  async bloomActive(): Promise<boolean> {
    return this.probeBloom();
  }

  /** 写入精确 Set 并续期 48 小时窗口；失败向上抛出，由调用方决定是否忽略。 */
  private async writeExact(key: string, ids: string[]): Promise<void> {
    await this.redis.sadd(key, ...ids);
    await this.redis.expire(key, EXACT_TTL_SECONDS);
  }

  /** 读取精确 Set；Redis 异常时降级为空集合，与既往行为一致。 */
  private async readExact(userId: number): Promise<number[]> {
    try {
      const members = await this.redis.smembers(
        "user:" + userId + EXACT_KEY_SUFFIX,
      );
      const ids: number[] = [];
      for (const member of members ?? []) {
        const parsed = Number(member);
        if (Number.isFinite(parsed)) ids.push(parsed);
      }
      return ids;
    } catch (err) {
      console.warn(
        "[seen] exact set read failed, treating as unseen: " + toErrorMessage(err),
      );
      return [];
    }
  }

  /** 逐条写入布隆过滤器；单条失败只记录警告，不影响已写入的精确 Set。 */
  private async writeBloom(userId: number, ids: string[]): Promise<void> {
    const client = this.rawClient();
    if (client == null) return;
    const bloomKey = this.bloomKey(userId);
    for (const chunk of chunked(ids, COMMAND_CHUNK)) {
      await Promise.all(
        chunk.map((id) =>
          client.call("BF.ADD", bloomKey, id).catch((err: unknown) => {
            console.warn("[seen] BF.ADD failed: " + toErrorMessage(err));
            return 0;
          }),
        ),
      );
    }
  }

  /** 单条布隆查询；任何异常都返回 false，宁可重复曝光也不误删候选。 */
  private async bloomExists(bloomKey: string, noteId: number): Promise<boolean> {
    const client = this.rawClient();
    if (client == null) return false;
    try {
      return Number(await client.call("BF.EXISTS", bloomKey, String(noteId))) === 1;
    } catch (err) {
      console.warn("[seen] BF.EXISTS failed: " + toErrorMessage(err));
      return false;
    }
  }

  /**
   * 确认该用户的布隆过滤器可用且已创建。
   * Redis 未加载 RedisBloom、连接失败或权限不足时返回 false 并记录一次探测结论，
   * 调用方据此走精确 Set 回退路径。
   */
  private async ensureFilter(userId: number): Promise<boolean> {
    if (!(await this.probeBloom())) return false;
    const client = this.rawClient();
    if (client == null) return false;
    const bloomKey = this.bloomKey(userId);
    try {
      await client.call("BF.INFO", bloomKey);
      return true;
    } catch (err) {
      if (!isNotFound(err)) return false;
      try {
        await client.call("BF.RESERVE", bloomKey, BLOOM_ERROR_RATE, BLOOM_CAPACITY);
        return true;
      } catch (reserveErr) {
        // 并发首写时另一个请求已完成 BF.RESERVE，此时"已存在"等价于可用。
        if (isItemExists(reserveErr)) return true;
        console.warn(
          "[seen] BF.RESERVE failed, falling back to exact set: " +
            toErrorMessage(reserveErr),
        );
        return false;
      }
    }
  }

  /** 探测 RedisBloom 能力；结论按 {@link PROBE_INTERVAL_MS} 缓存，避免每条命令都探测。 */
  private async probeBloom(): Promise<boolean> {
    const now = Date.now();
    if (this.bloomSupported != null && now < this.nextProbeAt) {
      return this.bloomSupported;
    }
    const client = this.rawClient();
    if (client == null) {
      this.bloomSupported = false;
      this.nextProbeAt = now + PROBE_INTERVAL_MS;
      return false;
    }
    try {
      try {
        await client.call("BF.INFO", PROBE_KEY);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        await client.call("BF.RESERVE", PROBE_KEY, BLOOM_ERROR_RATE, BLOOM_CAPACITY);
      }
      this.bloomSupported = true;
    } catch (err) {
      console.debug("[seen] RedisBloom unavailable: " + toErrorMessage(err));
      this.bloomSupported = false;
    }
    this.nextProbeAt = now + PROBE_INTERVAL_MS;
    return this.bloomSupported;
  }

  /** 取原生命令入口；连接对象缺少 call 时返回 null，走精确 Set 回退。 */
  private rawClient(): RawCommandClient | null {
    const candidate = this.redis as unknown as Partial<RawCommandClient>;
    if (typeof candidate.call !== "function") return null;
    return candidate as RawCommandClient;
  }

  private bloomKey(userId: number): string {
    return "user:" + userId + BLOOM_KEY_SUFFIX;
  }
}

/** RedisBloom 对不存在的键返回 "ERR not found"，据此区分"需要创建"和真正的故障。 */
function isNotFound(err: unknown): boolean {
  return errorText(err).includes("not found");
}

/** RedisBloom 对重复 BF.RESERVE 返回 "ERR item exists"，属并发下的正常结果。 */
function isItemExists(err: unknown): boolean {
  return errorText(err).includes("exists");
}

/** 统一提取错误文本用于分支判断，避免依赖具体错误类。 */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message.toLowerCase();
  return String(err).toLowerCase();
}

/** 把数组切成固定大小批次，尾部不足一批时原样返回。 */
function chunked<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    batches.push(items.slice(start, start + size));
  }
  return batches;
}
