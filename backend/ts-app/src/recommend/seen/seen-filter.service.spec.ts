import { describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { SeenFilterService } from "./seen-filter.service";

/**
 * 已看过滤器的布隆过滤器/精确 Set 双路径测试。
 * 目标：证明 RedisBloom 可用时长期记忆生效、命令缺失或报错时自动回退精确 Set，
 * 且任何异常都不会把未曝光的笔记误判为已看。
 */
describe("SeenFilterServiceTest", () => {
  /**
   * 构造同时具备精确 Set 与 RedisBloom 能力的 Redis 替身。
   * bloom 内保存"已写入布隆过滤器"的 noteId；filters 记录已 BF.RESERVE 的键。
   * 传入 supportBloom=false 时替身不暴露 call，模拟普通 Redis 未装 RedisBloom。
   */
  function createRedis(options: {
    supportBloom?: boolean;
    bloom?: Set<string>;
    exact?: Set<string>;
    existsError?: boolean;
  }) {
    const bloom = options.bloom ?? new Set<string>();
    const exact = options.exact ?? new Set<string>();
    const reserved = new Set<string>();
    const calls: string[] = [];
    const notFound = () => new Error("ERR not found");
    const call = vi.fn(async (command: string, ...args: string[]) => {
      calls.push(command);
      if (command === "BF.INFO") {
        if (!reserved.has(args[0] ?? "")) throw notFound();
        return ["Capacity", 100000];
      }
      if (command === "BF.RESERVE") {
        const key = args[0] ?? "";
        if (reserved.has(key)) throw new Error("ERR item exists");
        reserved.add(key);
        return "OK";
      }
      if (command === "BF.ADD") {
        bloom.add(String(args[1]));
        return 1;
      }
      if (command === "BF.EXISTS") {
        if (options.existsError === true) throw new Error("ERR module busy");
        return bloom.has(String(args[1])) ? 1 : 0;
      }
      throw new Error("ERR unknown command '" + command + "'");
    });
    const redis = {
      sadd: vi.fn(async (key: string, ...members: string[]) => {
        for (const member of members) exact.add(member);
        return members.length;
      }),
      expire: vi.fn(async () => 1),
      smembers: vi.fn(async () => [...exact]),
      // supportBloom 为 false 时故意不提供 call，走"命令缺失"降级分支。
      ...(options.supportBloom === false ? {} : { call }),
    };
    return { redis: redis as unknown as RedisClient, bloom, exact, calls, call };
  }

  // 测试点：RedisBloom 可用时，曝光同时写精确 Set 与布隆过滤器。
  // 预置：替身支持 BF.*；步骤：markSeen(7, [11, 12])；
  // 预期：read_notes 收到 11/12 且 TTL=48h，布隆过滤器也记录两条。
  it("writesExactSetAndBloomWhenModuleIsAvailable", async () => {
    const { redis, bloom, exact } = createRedis({});
    const service = new SeenFilterService(redis);

    await service.markSeen(7, [11, 12]);

    expect([...exact]).toEqual(["11", "12"]);
    expect(redis.expire).toHaveBeenCalledWith("user:7:read_notes", 48 * 3600);
    expect([...bloom]).toEqual(["11", "12"]);
    await expect(service.bloomActive()).resolves.toBe(true);
  });

  // 测试点：布隆过滤器独有的长期记忆必须能被读取，突破精确 Set 的 48h 窗口。
  // 预置：布隆过滤器含 21/22，精确 Set 只含 21；步骤：readSeenSubset([21,22,23])；
  // 预期：返回 {21,22}——22 只能由布隆路径命中，23 未命中不得误判。
  it("returnsBloomOnlyHitsBeyondTheExactSetWindow", async () => {
    const { redis } = createRedis({
      bloom: new Set(["21", "22"]),
      exact: new Set(["21"]),
    });
    const service = new SeenFilterService(redis);

    const seen = await service.readSeenSubset(7, [21, 22, 23]);

    expect([...seen].sort((a, b) => a - b)).toEqual([21, 22]);
  });

  // 测试点：Redis 未装 RedisBloom 时必须回退精确 Set，且不因缺少 call 抛错。
  // 预置：替身无 call、精确 Set 含 31；步骤：markSeen + readSeenSubset([31,32])；
  // 预期：写入走 sadd，读取返回 {31}，bloomActive() 为 false。
  it("fallsBackToExactSetWhenBloomCommandsAreMissing", async () => {
    const { redis, exact } = createRedis({
      supportBloom: false,
      exact: new Set(["31"]),
    });
    const service = new SeenFilterService(redis);

    await service.markSeen(7, [33]);
    const seen = await service.readSeenSubset(7, [31, 32]);

    expect([...exact].sort()).toEqual(["31", "33"]);
    expect([...seen]).toEqual([31]);
    await expect(service.bloomActive()).resolves.toBe(false);
  });

  // 测试点：BF.EXISTS 报错时按"未看过"处理，避免误删候选。
  // 预置：布隆过滤器含 41 但查询命令抛错、精确 Set 为空；步骤：readSeenSubset([41])；
  // 预期：返回空集合，候选不会被布隆故障隐藏。
  it("treatsBloomQueryErrorsAsUnseen", async () => {
    const { redis } = createRedis({
      bloom: new Set(["41"]),
      existsError: true,
    });
    const service = new SeenFilterService(redis);

    const seen = await service.readSeenSubset(7, [41]);

    expect(seen.size).toBe(0);
  });

  // 测试点：匿名用户没有任何已看存储，读写都必须短路。
  // 预置：userId=null；步骤：markSeen 与 readSeenSubset；
  // 预期：sadd/smembers 均未被调用、返回空集合。
  it("skipsAnonymousUsersEntirely", async () => {
    const { redis } = createRedis({});
    const service = new SeenFilterService(redis);

    await service.markSeen(null, [51]);
    const seen = await service.readSeenSubset(null, [51]);

    expect(redis.sadd).not.toHaveBeenCalled();
    expect(redis.smembers).not.toHaveBeenCalled();
    expect(seen.size).toBe(0);
  });

  // 测试点：BF.RESERVE 返回"已存在"说明并发首写已完成，必须视为可用而不是降级。
  // 预置：BF.INFO 恒报 not found、BF.RESERVE 报 item exists；
  // 步骤：markSeen(7,[61])；预期：bloomActive() 为 true，且仍写入精确 Set。
  it("treatsConcurrentBFReserveAsAvailable", async () => {
    const exact = new Set<string>();
    const reserved = new Set<string>(["user:7:seen_bloom"]);
    const call = vi.fn(async (command: string, ...args: string[]) => {
      if (command === "BF.INFO") throw new Error("ERR not found");
      if (command === "BF.RESERVE") {
        if (reserved.has(args[0] ?? "")) throw new Error("ERR item exists");
        reserved.add(args[0] ?? "");
        return "OK";
      }
      if (command === "BF.ADD") return 1;
      throw new Error("ERR unknown command");
    });
    const redis = {
      sadd: vi.fn(async (_key: string, ...members: string[]) => {
        for (const member of members) exact.add(member);
        return members.length;
      }),
      expire: vi.fn(async () => 1),
      smembers: vi.fn(async () => [...exact]),
      call,
    } as unknown as RedisClient;
    const service = new SeenFilterService(redis);

    await service.markSeen(7, [61]);

    expect([...exact]).toEqual(["61"]);
    await expect(service.bloomActive()).resolves.toBe(true);
  });
});
