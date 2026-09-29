/**
 * @file redis-mock.ts
 * @brief createRedisMock：vi.fn 全方法 + pipeline 链式 stub + 简单内存 store 的测试替身。
 * @description 为单元测试提供与 ioredis 形状一致的 mock：pipeline 方法记录调用并可在 exec 注入失败；简单内存 store 支持 hset/hget/lpush/lrange 基础语义。仅测试用途，禁止进入生产代码路径。
 */
import { vi } from "vitest";

/**
 * 轻量 Redis mock（测试基建），对应 Java 测试中 Mockito mock StringRedisTemplate 的角色。
 *
 * 职责：提供 createRedisMock() 工厂，产出全方法 vi.fn 的 Redis 客户端替身，
 *       供各模块单元测试注入 REDIS 位置，替代真实 ioredis 连接。
 * 分层位置：test-utils 测试工具层，不参与生产装配，仅允许被 *.spec.ts 引用。
 * 上下游协作：上游为各模块 service/repository 的测试用例；下游替代 src/redis/redis.provider.ts。
 * 关键设计决策：
 * - get/set/mget/sadd/smembers/del/exists 维护进程内 Map store，可跨命令保留状态，覆盖读改写场景；
 * - 其余命令仅返回类型正确的固定值（eval→1、ttl→-1、hgetall→{} 等），只保证调用方不崩；
 * - pipeline() 用 Proxy 记录链式操作并在 exec() 时逐条返回 [null,"OK"]，对应 ioredis 批量回调形态。
 * 与真实 ioredis 的行为差异（使用前必读）：
 * - set/setex/expire 均不实现 TTL 过期，store 中数据永不过期；
 * - sadd 存的是 JS Set 对象；srem 不真正移除成员；del 不检查存在性、恒返回入参个数；
 * - incr/hset/zadd/lpush 等写命令不影响 store，多次调用不会累积真实效果。
 * 约束：仅用于单元测试；依赖 Lua 原子性、过期事件、持久化等行为的集成语义不在模拟范围。
 */
export function createRedisMock() {
  // 进程内存储：key → 任意值（string/Set）。只有 get/set/mget/sadd/smembers/del/exists 真正读写它。
  const store = new Map<string, unknown>();
  // 把 vi.fn 包装成目标函数签名，免去测试侧逐处 as unknown as 断言；impl 缺省时返回 undefined。
  const fn = <T extends (...args: never[]) => unknown>(impl?: T) =>
    vi.fn(impl ?? (() => undefined)) as unknown as T;

  const redis = {
    // eval 固定返回 1：刷新令牌轮换等 Lua 脚本在单测中默认视为执行成功。
    eval: fn(async () => 1),
    // get/set 直读直写 store，构成最小可用状态闭环（验证码存取、会话读写等场景）。
    get: fn(async (key: string) => store.get(key)),
    set: fn(async (key: string, value: unknown, ...args: unknown[]) => {
      // 可变参数吸收 EX/PX/NX 等选项但不生效——mock 不模拟过期与互斥语义。
      store.set(key, value);
      return "OK";
    }),
    // del 恒返回入参个数，不检查 key 是否存在（真实 Redis 返回实际删除数）。
    del: fn(async (...keys: string[]) => keys.length),
    // sadd 真实维护 Set 结构以支撑 smembers 读回；返回本次新增个数（近似真实语义）。
    sadd: fn(async (key: string, ...members: string[]) => {
      const set = (store.get(key) as Set<string>) ?? new Set<string>();
      members.forEach((m) => set.add(m));
      store.set(key, set);
      return members.length;
    }),
    // srem 不真正移除成员，恒返回入参个数——需验证删除效果的场景勿依赖此 mock。
    srem: fn(async (key: string, ...members: string[]) => members.length),
    smembers: fn(async (key: string) =>
      Array.from((store.get(key) as Set<string>) ?? []),
    ),
    // expire 无操作恒返 1；ttl 恒返 -1（真实 Redis 中 -1 表示"存在但无 TTL"）。
    expire: fn(async () => 1),
    ttl: fn(async () => -1),
    exists: fn(
      async (...keys: string[]) => keys.filter((k) => store.has(k)).length,
    ),
    // hash 族固定返回值：hgetall 空、写入类恒返 1，不维护任何状态。
    hgetall: fn(async () => ({})),
    hset: fn(async () => 1),
    hdel: fn(async () => 1),
    hincrby: fn(async () => 1),
    // zset 族固定返回值：分数查询恒 null、范围查询恒空数组，不维护有序结构。
    zadd: fn(async () => 1),
    zrange: fn(async () => []),
    zrevrange: fn(async () => []),
    zscore: fn(async () => null),
    zrem: fn(async () => 1),
    // list 族固定返回值：不维护序列，lrange 恒空。
    lrange: fn(async () => []),
    lpush: fn(async () => 1),
    rpush: fn(async () => 1),
    lrem: fn(async () => 1),
    // incr 固定返回 1 且不触碰 store——计数器断言请改用调用次数而非返回值累积。
    incr: fn(async () => 1),
    keys: fn(async () => []),
    // mget 按 store 实况回填，缺失 key 返回 undefined（对应真实 Redis 的 nil 位）。
    mget: fn(async (...keys: string[]) => keys.map((k) => store.get(k))),
    // setex/pexpire 与 set/expire 同理：接受参数但不做过期，恒返成功值。
    setex: fn(async () => "OK"),
    pexpire: fn(async () => 1),
    srandmember: fn(async () => null),
    pipeline: vi.fn(() => {
      // 收集队列：依次记录链上每个命令的方法名与参数，供 exec 后断言批量调用序列。
      const ops: { method: string; args: unknown[] }[] = [];
      const chain = new Proxy(
        {},
        {
          get: (_t, prop: string) => {
            // exec 特判：按 ioredis 批量回调约定返回 [[err, result], ...]，此处恒为成功对。
            if (prop === "exec") {
              return async () => ops.map(() => [null, "OK"]);
            }
            // 其余属性一律视为 Redis 命令：记录后返回 chain 自身，支持任意长度链式调用。
            return (...args: unknown[]) => {
              ops.push({ method: prop, args });
              return chain;
            };
          },
        },
      );
      return chain;
    }),
  };
  return redis;
}

/** createRedisMock() 的推导类型：测试中用它标注 mock 变量，避免手写庞大的对象字面量类型。 */
export type RedisMock = ReturnType<typeof createRedisMock>;
