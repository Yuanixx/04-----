/**
 * @file admin-config.service.ts
 * @brief 推荐运行时配置服务：Redis Hash 存储 + Lua 原子替换 + 单调版本号。
 * @description 配置以 section Hash 落 Redis，写入经 EVAL 完成 DEL+HSET+版本自增的原子替换；版本号取 max(Redis 版本, DB 历史) 保证只增不减。回滚通过复制历史快照创建新版本实现，绝不覆盖历史。缓存失效后由 RecommendationConfigService 的 TTL 缓存自然收敛。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { SQL_EXECUTOR, SqlExecutor } from "../../db/sql-executor";
import { REDIS, RedisClient } from "../../redis/redis.provider";

// Redis 中保存"当前生效配置"的 Hash key：field 为顶层配置 section 名，
// value 为该 section 的 JSON 字符串。推荐服务运行时直读它，改配置即时生效。
const CONFIG_KEY = "rec:config";
// Redis 版本号计数器（string 存数字字符串）。每次写配置经 Lua 原子自增；
// 对外暴露前会与 PostgreSQL config_history 的 MAX(version) 取 max，
// 保证计数器丢失（清空/淘汰）后版本号仍单调不回退。
const CONFIG_VERSION_KEY = "rec:config:version";

// 版本号分配 Lua 脚本：GET 与 SET 在单次原子执行内完成，并发写不会拿到同一版本。
// 步骤：1) 读计数器，缺省按 0；2) 若小于 PG 历史最大版本（ARGV[1]）先抬升到该水位，
// 用于 Redis 计数器丢失后从 DB 恢复；3) 自增写回并返回新版本号。
const NEXT_CONFIG_VERSION_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local historyMax = tonumber(ARGV[1])
if current < historyMax then
  current = historyMax
end
current = current + 1
redis.call('SET', KEYS[1], tostring(current))
return current
`;

/** 原子替换整个配置 Hash：DEL + HSET 在单次 Lua 执行内完成，避免并发读看到空配置。 */
const REPLACE_CONFIG_SCRIPT = `
local key = KEYS[1]
redis.call('DEL', key)
for i = 1, #ARGV, 2 do
  redis.call('HSET', key, ARGV[i], ARGV[i + 1])
end
return 1
`;

/**
 * 推荐配置的在线状态和持久历史 owner（对应 Java AdminConfigService）。
 * Redis 保存当前配置，PostgreSQL 保存版本快照；两种存储不共享事务，
 * 写入顺序和既有失败语义保持显式。
 */
@Injectable()
export class AdminConfigService {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
  ) {}

  /** 读取并解码 Redis Hash 中的全部顶层配置 section。 */
  async getConfig(): Promise<Record<string, unknown>> {
    // HGETALL 一次取回整个配置 Hash；key 不存在时返回空对象而非报错，
    // 调用方（推荐服务）据此回退到各 section 的内置默认值。
    const raw = await this.redis.hgetall(CONFIG_KEY);
    // Hash 的 value 是 JSON 字符串，逐个反序列化还原为结构化值；
    // 非 JSON 内容原样返回字符串，兼容手工写入的旧数据，不让读取路径抛错。
    const decoded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      decoded[key] = deserializeConfigValue(value);
    }
    return decoded;
  }

  /** 按 key 返回原始配置值，缺失时使用调用方默认值。 */
  async getConfigValue(key: string, defaultValue: string): Promise<string> {
    // 单 field 读取比 HGETALL 更省网络与解析开销，适合只取一个开关的场景。
    const rawValue = await this.redis.hget(CONFIG_KEY, key);
    // 缺失 field 返回 null 时回退默认值；String() 统一类型，屏蔽驱动返回差异。
    return rawValue != null ? String(rawValue) : defaultValue;
  }

  /** 合并 Redis 在线版本与 PostgreSQL 历史最大版本，返回单调读取视图。 */
  async getCurrentConfigVersion(): Promise<number> {
    // 先查 PostgreSQL 历史最大版本作为持久化水位线（无记录时 COALESCE 归 0）。
    const historyMax = await this.executor.queryForObject<number>(
      "SELECT COALESCE(MAX(version), 0) FROM config_history WHERE config_key = ?",
      [CONFIG_KEY],
    );
    // 再读 Redis 计数器的在线水位；两者取 max 得到"单调不减"的读取视图。
    const redisValue = await this.redis.get(CONFIG_VERSION_KEY);
    let redisVersion = 0;
    if (redisValue != null) {
      // 计数器被写入脏数据时降级为 0 并告警，避免 NaN 污染后续比较。
      const parsed = Number(redisValue);
      if (Number.isFinite(parsed)) {
        redisVersion = parsed;
      } else {
        console.warn(`Ignoring invalid Redis config version: ${redisValue}`);
      }
    }
    // 取 max 而非直接信 Redis：计数器清零后版本号不能回退，
    // 否则按版本号排序的历史查询会出现新旧错乱。
    return Math.max(redisVersion, historyMax ?? 0);
  }

  /** 有界分页读取配置历史，并把 JSONB 快照还原为对象。 */
  async getConfigHistory(
    page: number,
    size: number,
  ): Promise<Record<string, unknown>> {
    // 页参数先做有界校验（page>=0、1<=size<=100），防止恶意大 size 拖垮数据库。
    validatePage(page, size);
    // 总数与明细共用同一 WHERE（config_key 固定），保证 total 与 items 口径一致。
    const total = await this.executor.queryForObject<number>(
      "SELECT COUNT(*) FROM config_history WHERE config_key = ?",
      [CONFIG_KEY],
    );
    // 按 version 倒序：最新快照排最前，符合后台"先看最近改动"的习惯；
    // id DESC 作为同 version 的稳定次序兜底；OFFSET = page*size 偏移分页。
    const raw = await this.executor.queryForList<Record<string, unknown>>(
      `SELECT id, config_key, config, version, operator, comment, created_at
       FROM config_history
       WHERE config_key = ?
       ORDER BY version DESC, id DESC
       LIMIT ? OFFSET ?`,
      [CONFIG_KEY, size, page * size],
    );
    // JSONB 列驱动可能返回对象或字符串，这里统一再反序列化一次，
    // 确保响应里 config 是真正的嵌套对象而非转义后的文本。
    const items = raw.map((row) => {
      const item: Record<string, unknown> = { ...row };
      if ("config" in item) {
        item.config = deserializeConfigValue(item.config);
      }
      return item;
    });
    return { items, total: total ?? 0, page, size };
  }

  /** 覆盖 Redis 在线配置并写入 PostgreSQL 历史；两种存储不在同一事务中。 */
  async updateConfig(config: Record<string, unknown>): Promise<void> {
    // 空配置会整体清空线上推荐行为，在入口直接拒绝而不是静默接受。
    if (config == null || Object.keys(config).length === 0) {
      throw BusinessException.badRequest(
        "Recommendation config must not be empty",
      );
    }
    // 每个 section 序列化为 JSON 字符串（Hash value 只能存字符串），
    // 编码阶段顺带拒绝空白 key 与不可序列化的值，避免写进半个坏配置。
    const encoded = encodeConfig(config);
    // 变更前快照：PostgreSQL 历史写失败时用它把 Redis 恢复到一致状态。
    const previous = await this.readRawConfig();
    // 先分配全局单调版本号（Lua 原子自增）；失败则整体中止，不产生半写状态。
    const version = await this.nextConfigVersion();
    // 第一步写 Redis：Lua 内 DEL+HSET 原子替换，读方不会看到空配置窗口。
    await this.replaceConfig(encoded);
    // 第二步写 PostgreSQL 历史：与 Redis 无共享事务。失败时不能留下"线上已生效但无历史"
    // 的不可审计状态，因此补偿回滚 Redis 并告警，再把错误抛给调用方。
    const snapshot = serializeSnapshot(config);
    try {
      await this.executor.update(
        "INSERT INTO config_history (config_key, config, version) VALUES (?, ?::jsonb, ?)",
        [CONFIG_KEY, snapshot, version],
      );
    } catch (err) {
      await this.compensateFailedHistoryWrite(previous, "update", version, err);
      throw err;
    }
    // 提交后打运营日志：版本号 + 变更涉及的 section 名，便于事后排查。
    console.info(
      `Config updated: version=${version}, keys=${Object.keys(config)}`,
    );
  }

  /** 恢复指定历史快照，并把回滚本身记录为新的单调版本。 */
  async rollbackConfig(version: number): Promise<void> {
    // 版本必须为正数：0 或负数不可能存在于历史表，提前拦截省一次查询。
    if (version <= 0) {
      throw BusinessException.badRequest("Config version must be positive");
    }
    // 取目标版本的快照原文；同 version 理论唯一，created_at/id DESC 仅作稳定排序兜底。
    const snapshots = await this.executor.queryForList<string>(
      `SELECT config::text
       FROM config_history
       WHERE config_key = ? AND version = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [CONFIG_KEY, version],
    );
    const snapshot = snapshots[0];
    // 找不到对应版本说明请求了从未产生过的回滚点，按业务语义返回 404。
    if (snapshot == null || snapshot.trim() === "") {
      throw BusinessException.notFound(
        "Config snapshot not found for version " + version,
      );
    }
    // 快照原文损坏属于数据问题而非用户输入问题，抛普通 Error 走 500 INTERNAL_ERROR。
    let restored: Record<string, unknown>;
    try {
      restored = JSON.parse(snapshot) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        "Failed to parse config snapshot for version " + version,
        { cause: err },
      );
    }
    // 回滚不是原地改历史，而是把旧快照内容作为新版本再次上线：
    // 历史链保持只追加（append-only），可完整审计"何时从哪个版本回滚"。
    const encoded = encodeConfig(restored);
    const previous = await this.readRawConfig();
    const rollbackVersion = await this.nextConfigVersion();
    await this.replaceConfig(encoded);
    // 历史表写入快照原文 snapshot（而非重新序列化结果），保证字节级一致。
    // 与 updateConfig 同一补偿语义：历史写失败则把 Redis 恢复回滚前内容。
    try {
      await this.executor.update(
        "INSERT INTO config_history (config_key, config, version) VALUES (?, ?::jsonb, ?)",
        [CONFIG_KEY, snapshot, rollbackVersion],
      );
    } catch (err) {
      await this.compensateFailedHistoryWrite(
        previous,
        "rollback",
        rollbackVersion,
        err,
      );
      throw err;
    }
    console.info(
      `Config rollback created version=${rollbackVersion} from targetVersion=${version}, restored keys=${Object.keys(restored)}`,
    );
  }

  /** 读取 Redis 当前配置原文（field → JSON 字符串），用于失败补偿。 */
  private async readRawConfig(): Promise<Record<string, string>> {
    const raw = await this.redis.hgetall(CONFIG_KEY);
    return raw ?? {};
  }

  /**
   * 历史写失败后的补偿：把 Redis 恢复到变更前内容并输出结构化告警。
   *
   * <p>补偿成功时线上配置与历史表重新一致，版本号会出现一个空洞（单调不回退，可接受）；
   * 补偿失败说明 Redis 已生效但历史缺失，属于需要人工介入的不一致状态，
   * 用 `[ALERT][CRITICAL]` 前缀告警，让日志采集侧可以直接按前缀配置告警规则。
   */
  private async compensateFailedHistoryWrite(
    previous: Record<string, string>,
    operation: string,
    version: number,
    cause: unknown,
  ): Promise<void> {
    const reason = cause instanceof Error ? cause.message : String(cause);
    try {
      if (Object.keys(previous).length === 0) {
        // 变更前没有在线配置：补偿就是删掉本次写入的 Hash，读方回退到内置默认值。
        await this.redis.del(CONFIG_KEY);
      } else {
        await this.replaceConfig(previous);
      }
      console.error(
        `[ALERT] config ${operation} history write failed, redis restored to previous content: version=${version}, cause=${reason}`,
      );
    } catch (rollbackErr) {
      const rollbackReason =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      console.error(
        `[ALERT][CRITICAL] config ${operation} compensation failed, redis and config_history are inconsistent: version=${version}, cause=${reason}, compensationError=${rollbackReason}`,
      );
    }
  }

  /**
   * 分配下一个全局单调配置版本号。
   * 返回：新版本号（正整数）。
   * 抛出：Lua 返回非法值时抛 Error（走 500），说明 Redis 行为异常需人工介入。
   */
  private async nextConfigVersion(): Promise<number> {
    // 以 PG 历史最大版本作为 Lua 的下限种子（ARGV[1]）：
    // Redis 计数器丢失时自动抬升到 DB 水位，避免新版本与历史版本号冲突。
    const historyMax = await this.executor.queryForObject<number>(
      "SELECT COALESCE(MAX(version), 0) FROM config_history WHERE config_key = ?",
      [CONFIG_KEY],
    );
    // EVAL 带 1 个 key + 种子参数；GET+SET 在脚本内原子执行，天然防并发重号。
    const version = await this.redis.eval(
      NEXT_CONFIG_VERSION_SCRIPT,
      1,
      CONFIG_VERSION_KEY,
      String(historyMax ?? 0),
    );
    // eval 返回 number 或批量回复字符串，统一转 number 并做正数防御。
    if (version == null || Number(version) <= 0) {
      throw new Error("Failed to allocate recommendation config version");
    }
    return Number(version);
  }

  /** 以单次 Lua 原子替换整个配置 Hash（DEL + HSET），避免并发读看到空配置。 */
  private async replaceConfig(encoded: Record<string, string>): Promise<void> {
    // 把 {section: json} 对象摊平成 ARGV 序列 [k1, v1, k2, v2, ...]，
    // 与 Lua 脚本里按步长 2 遍历 ARGV 的约定配对。
    const args: string[] = [];
    for (const [key, value] of Object.entries(encoded)) {
      args.push(key, value);
    }
    // 单 key（CONFIG_KEY）+ 变长 ARGV；DEL 与全部 HSET 在脚本内一次执行完，
    // 中间不存在其他命令可见的"Hash 已删但未写回"窗口。
    await this.redis.eval(REPLACE_CONFIG_SCRIPT, 1, CONFIG_KEY, ...args);
  }
}

// 分页边界校验：page 从 0 起；size 上限 100，防止单次查询拉取过多历史行。
function validatePage(page: number, size: number): void {
  if (page < 0) {
    throw BusinessException.badRequest("page must not be negative");
  }
  if (size < 1 || size > 100) {
    throw BusinessException.badRequest("size must be between 1 and 100");
  }
}

// 把顶层配置对象编码为 Hash 可存的 {section: JSON 字符串}；
// 空白 key 与不可序列化的值都在入口拒绝，避免把半个坏配置写进 Redis。
function encodeConfig(config: Record<string, unknown>): Record<string, string> {
  const encoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key == null || key.trim() === "") {
      throw BusinessException.badRequest(
        "Recommendation config contains a blank key",
      );
    }
    try {
      encoded[key] = JSON.stringify(value);
    } catch {
      throw BusinessException.badRequest(
        "Recommendation config value is not JSON serializable: " + key,
      );
    }
  }
  return encoded;
}

// 整包快照序列化；失败属服务器内部问题，抛 Error 走 500 而非 400。
function serializeSnapshot(config: Record<string, unknown>): string {
  try {
    return JSON.stringify(config);
  } catch {
    throw new Error("Failed to serialize config snapshot");
  }
}

// 宽松反序列化：JSON 合法则还原为结构化值；否则原样返回字符串，
// 兼容手工写进 Redis 的非 JSON 配置项，保证读取路径永不抛错。
function deserializeConfigValue(value: unknown): unknown {
  if (value == null) {
    return null;
  }
  const text = String(value);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
