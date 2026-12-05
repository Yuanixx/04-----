import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import type { RedisClient } from "../../redis/redis.provider";
import type { AdminUserDetailResponse } from "../dto/admin-user-detail.response";
import { AdminUserUpdateRequest } from "../dto/admin-user-update.request";
import { AdminAuditService } from "./admin-audit.service";
import { AdminConfigService } from "./admin-config.service";
import { AdminDashboardService } from "./admin-dashboard.service";
import { AdminExperimentService } from "./admin-experiment.service";
import { AdminNoteService } from "./admin-note.service";
import { AdminOutboxService } from "./admin-outbox.service";
import { AdminService } from "./admin.service";
import { AdminUserMutationService } from "./admin-user-mutation.service";
import { AdminUserPersonaService } from "./admin-user-persona.service";
import { AdminUserQueryService } from "./admin-user-query.service";

/**
 * 管理 facade 的配置版本单调性、审核并发抢占和用户管理回归测试
 * （对应 Java AdminServiceTest）。Redis 与 PostgreSQL 均使用 mock；
 * 测试从 facade 进入 owning service，并显式验证事务边界留在 owning service。
 */
describe("AdminService", () => {
  let executor: ReturnType<typeof createMockExecutor>;
  let redis: ReturnType<typeof createMockRedis>;
  let refreshTokenStore: { revokeAll: ReturnType<typeof vi.fn> };
  let service: AdminService;
  let configService: AdminConfigService;
  let noteService: AdminNoteService;
  let auditService: AdminAuditService;
  let mutationService: AdminUserMutationService;
  let userQueryService: AdminUserQueryService;

  beforeEach(() => {
    executor = createMockExecutor();
    redis = createMockRedis();
    refreshTokenStore = { revokeAll: vi.fn() };
    executor.update.mockResolvedValue(1);
    noteService = new AdminNoteService(
      executor,
      // outbox 桩：状态事件的落库不属于本用例关注点，但必须可调用，
      // 否则「事件与状态同事务」这条链路会在断言事务次数前就断掉。
      { enqueueViaExecutor: vi.fn().mockResolvedValue(undefined) } as never,
    );
    userQueryService = new AdminUserQueryService(executor);
    configService = new AdminConfigService(
      redis as unknown as RedisClient,
      executor,
    );
    auditService = new AdminAuditService(
      redis as unknown as RedisClient,
      executor,
      noteService,
    );
    mutationService = new AdminUserMutationService(
      executor,
      refreshTokenStore as never,
      userQueryService,
    );
    service = new AdminService(
      configService,
      new AdminDashboardService(redis as unknown as RedisClient, executor),
      new AdminExperimentService(redis as unknown as RedisClient),
      auditService,
      userQueryService,
      new AdminUserPersonaService(redis as unknown as RedisClient, executor),
      mutationService,
      noteService,
      // outbox 运维面只做统计/重投，本用例不覆盖其行为，用真实实例挂载即可。
      new AdminOutboxService(executor),
    );
  });

  // 测试点：配置版本在回滚创建 v8 后，下一次更新必须分配 v9（单调递增）。
  // 预置：eval 编排 rollback 分配 8/替换/更新分配 9/替换，历史查询返回 v8 快照；
  // 步骤：rollbackConfig(3) 后再 updateConfig；
  // 预期：两次 INSERT 的版本号为 [8,9]（不复用目标版本 3）、eval 共 4 次
  // （2 次分配 + 2 次原子替换）、不再单独调用 del/hset/get。
  it("回滚创建新版本 8 后，下一次更新必须分配 9，不能复用目标版本 3 或覆盖历史", async () => {
    // eval 调用顺序：rollback 版本分配 → 原子替换 → update 版本分配 → 原子替换。
    redis.eval
      .mockResolvedValueOnce(8)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(9)
      .mockResolvedValueOnce(1);
    executor.queryForObject.mockResolvedValueOnce(7).mockResolvedValueOnce(8);
    executor.queryForList.mockResolvedValueOnce([
      '{"rerank":{"mmrLambda":0.7}}',
    ]);

    await service.rollbackConfig(3);
    await service.updateConfig({ rerank: { mmrLambda: 0.8 } });

    const inserts = executor.update.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO config_history"),
    );
    expect(inserts.map(([, params]) => (params as unknown[])[2])).toEqual([
      8, 9,
    ]);
    // 版本分配 2 次 + 原子替换 Hash 2 次（DEL+HSET 合并进 Lua，不再单独调用）。
    expect(redis.eval).toHaveBeenCalledTimes(4);
    expect(redis.del).not.toHaveBeenCalled();
    expect(redis.hset).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();
  });

  // 测试点：第二位审核者抢占 PENDING 行失败时应返回 409 且不推进关联笔记状态。
  // 预置：待审任务指向 NOTE 91，抢占 UPDATE 影响行数 0；
  // 步骤：reviewAuditTask(41, 7, "approve", ...) 并捕获异常；
  // 预期：409、无 "UPDATE note SET status" 调用、revokeAll 未被调用。
  it("第二位审核者抢占 PENDING 行失败时返回 409，且绝不能继续推进关联笔记状态", async () => {
    executor.queryForList.mockResolvedValueOnce([
      { target_type: "NOTE", target_id: 91 },
    ]);
    executor.update.mockResolvedValueOnce(0);

    await expectStatus(
      service.reviewAuditTask(41, 7, "approve", "looks good"),
      409,
    );

    const noteCalls = executor.update.mock.calls.filter(([sql]) =>
      String(sql).includes("UPDATE note SET status"),
    );
    expect(noteCalls).toHaveLength(0);
    expect(refreshTokenStore.revokeAll).not.toHaveBeenCalled();
  });

  // 测试点：审核抢占成功后必须经笔记 owner 推进状态，facade 不得复制笔记写入。
  // 预置：待审任务指向 NOTE 91，抢占成功；
  // 步骤：reviewAuditTask(41, 7, "approve", ...)；
  // 预期：存在一条 "UPDATE note SET status..." 且参数为 APPROVED,91 的调用。
  it("审核抢占成功后必须经笔记 owner 推进状态，而不是在 facade 中复制笔记写入", async () => {
    executor.queryForList.mockResolvedValueOnce([
      { target_type: "NOTE", target_id: 91 },
    ]);

    await service.reviewAuditTask(41, 7, "approve", "looks good");

    expect(
      executor.update.mock.calls.some(
        ([sql, params]) =>
          String(sql) ===
            "UPDATE note SET status = ?, updated_at = NOW() WHERE id = ?" &&
          (params as unknown[]).join(",") === "APPROVED,91",
      ),
    ).toBe(true);
  });

  // 测试点：历史快照应解码为嵌套对象，且 size>100 必须在访问数据库前以 400 拒绝。
  // 预置：总数 1 + 一条 JSON 配置快照；
  // 步骤：getConfigHistory(0, 20) 后再请求 size=101；
  // 预期：快照 config 解码为 {ranking:{ctr:0.4}}、越界请求 400 且
  // queryForObject 仅被调用一次（参数校验先于 DB）。
  it("历史快照应解码为嵌套对象，同时 size>100 必须在访问数据库前以 400 拒绝", async () => {
    executor.queryForObject.mockResolvedValueOnce(1);
    executor.queryForList.mockResolvedValueOnce([
      { id: 5, version: 8, config: '{"ranking":{"ctr":0.4}}' },
    ]);

    const history = await service.getConfigHistory(0, 20);

    expect(history.total).toBe(1);
    expect(history.page).toBe(0);
    expect((history.items as unknown[])[0]).toMatchObject({
      config: { ranking: { ctr: 0.4 } },
    });

    await expectStatus(service.getConfigHistory(0, 101), 400);
    expect(executor.queryForObject).toHaveBeenCalledTimes(1);
  });

  // 测试点：在线 Redis 版本落后于持久历史时，对外版本应取数据库较大值保持单调。
  // 预置：Redis 返回 "7"、数据库计数返回 9；
  // 步骤：getCurrentConfigVersion()；
  // 预期：返回 9（版本号只增不减的不变量）。
  it("在线 Redis 版本落后于持久历史时，对外版本取数据库较大值以保持单调", async () => {
    redis.get.mockResolvedValueOnce("7");
    executor.queryForObject.mockResolvedValueOnce(9);

    expect(await service.getCurrentConfigVersion()).toBe(9);
  });

  // 测试点：用户列表应把筛选条件传给数据库并把 snake_case 行转为 camelCase record。
  // 预置：总数 1 + 一条含中文昵称与统计列的用户行；
  // 步骤：getUsers(0, 20, "active", "admin", "42")，另测 page=-1；
  // 预期：COUNT/列表 SQL 携带 [ACTIVE, ADMIN, %42%...] 与排序分页参数、
  // 行映射保留 lastActiveAt/likeReceivedCount、负页码 400。
  it("用户列表应把筛选条件传给数据库，并把 snake_case 行转换成稳定的 camelCase record", async () => {
    const createdAt = new Date("2026-07-01T08:00:00Z");
    const updatedAt = new Date("2026-07-02T08:00:00Z");
    const lastActiveAt = new Date("2026-07-03T08:00:00Z");
    const row = {
      id: 42,
      nickname: "林岚",
      email: "lin@example.com",
      avatar_url: "https://cdn.example.com/42.png",
      gender: "FEMALE",
      role: "ADMIN",
      status: "ACTIVE",
      created_at: createdAt,
      updated_at: updatedAt,
      last_active_at: lastActiveAt,
      note_count: 12,
      follower_count: 30,
      following_count: 8,
      like_received_count: 96,
    };
    executor.queryForObject.mockResolvedValueOnce(1);
    executor.queryForList.mockResolvedValueOnce([row]);

    const result = await service.getUsers(0, 20, "active", "admin", "42");

    const countCall = executor.queryForObject.mock.calls[0];
    expect(String(countCall[0]).includes("COUNT(*) FROM cc_user")).toBe(true);
    expect(countCall[1]).toEqual(["ACTIVE", "ADMIN", "%42%", "%42%", "42"]);
    const listCall = executor.queryForList.mock.calls[0];
    expect(String(listCall[0]).includes("ORDER BY u.created_at DESC")).toBe(
      true,
    );
    expect(listCall[1]).toEqual([
      "ACTIVE",
      "ADMIN",
      "%42%",
      "%42%",
      "42",
      20,
      0,
    ]);

    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      id: 42,
      nickname: "林岚",
      lastActiveAt,
      likeReceivedCount: 96,
    });

    await expectStatus(service.getUsers(-1, 20, null, null, null), 400);
  });

  // 测试点：用户输入中的 LIKE 通配符必须按字面量匹配，不得扩大为任意结果。
  // 预置：搜索词 "100%_done"（含 % 与 _）；
  // 步骤：getUsers(0, 20, null, null, "100%_done")；
  // 预期：传给 SQL 的模式为转义后的 "%100\%\_done%"、精确匹配串原样传递，
  // 结果为空（total=0）。
  it("用户输入中的 LIKE 通配符必须按字面量匹配，不能把百分号或下划线扩大为任意结果", async () => {
    const escapedPattern = "%100\\%\\_done%";
    executor.queryForObject.mockResolvedValueOnce(0);
    executor.queryForList.mockResolvedValueOnce([]);

    const result = await service.getUsers(0, 20, null, null, "100%_done");

    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
    expect(executor.queryForObject.mock.calls[0][1]).toEqual([
      escapedPattern,
      escapedPattern,
      "100%_done",
    ]);
    expect(executor.queryForList.mock.calls[0][1]).toEqual([
      escapedPattern,
      escapedPattern,
      "100%_done",
      20,
      0,
    ]);
  });

  // 测试点：画像响应应只含聚合趋势/分布，并合并在线推荐使用的 Redis 兴趣标签。
  // 预置：汇总/日活/事件类型/类目四组查询桩 + Redis zrevrange 返回兴趣标签；
  // 步骤：getUserPersona(7, 14) 并检查 SQL 与响应；
  // 预期：totalEvents/activeDays/searchCount/dwell 数值正确、日期按 UTC 取整、
  // interests 合并 Redis 标签 [{tag:"旅行",score:3.5}]、SQL 使用 UTC 时区转换。
  it("画像响应只包含聚合趋势/分布，并合并在线推荐使用的 Redis 兴趣标签", async () => {
    const lastActiveAt = new Date("2026-07-18T08:00:00Z");
    executor.queryForObject.mockResolvedValueOnce(1).mockResolvedValueOnce(3);
    executor.queryForMap.mockResolvedValueOnce({
      total_events: 24,
      active_days: 5,
      average_dwell_time_seconds: "0.100000000000000005",
      last_active_at: lastActiveAt,
    });
    executor.queryForList
      .mockResolvedValueOnce([
        { activity_date: new Date("2026-07-18T00:00:00Z"), event_count: 6 },
      ])
      .mockResolvedValueOnce([{ label: "like", event_count: 4 }])
      .mockResolvedValueOnce([{ label: "旅行", event_count: 9 }]);
    redis.zrevrange.mockResolvedValueOnce(["旅行", "3.5"]);

    const result = await service.getUserPersona(7, 14);

    expect(result.totalEvents).toBe(24);
    expect(result.activeDays).toBe(5);
    expect(result.searchCount).toBe(3);
    expect(result.averageDwellTimeSeconds).toBe(Number("0.100000000000000005"));
    expect(result.dailyActivity).toEqual([{ date: "2026-07-18", count: 6 }]);
    expect(result.eventTypes[0].label).toBe("like");
    expect(result.categories[0].label).toBe("旅行");
    expect(result.interests).toEqual([{ tag: "旅行", score: 3.5 }]);

    const summaryCall = executor.queryForMap.mock.calls[0];
    expect(
      String(summaryCall[0]).includes(
        "COUNT(DISTINCT (timestamp AT TIME ZONE 'UTC')::date)",
      ),
    ).toBe(true);
    expect(
      executor.queryForList.mock.calls.some(([sql]) =>
        String(sql).includes(
          "(timestamp AT TIME ZONE 'UTC')::date AS activity_date",
        ),
      ),
    ).toBe(true);
    expect(
      executor.queryForList.mock.calls.some(([sql]) =>
        String(sql).includes("c.id = b.category_id"),
      ),
    ).toBe(true);
  });

  // 测试点：状态写接口在访问数据库和 Redis 前就应拒绝非正数用户 ID。
  // 预置：targetUserId=0 的非法请求；
  // 步骤：updateUserStatus(1, 0, "ACTIVE") 并捕获异常；
  // 预期：400、executor.update 与 revokeAll 均未被调用（参数校验前置）。
  it("状态写接口必须在访问数据库和 Redis 前拒绝非正数用户 ID", async () => {
    await expectStatus(service.updateUserStatus(1, 0, "ACTIVE"), 400);
    expect(executor.update).not.toHaveBeenCalled();
    expect(refreshTokenStore.revokeAll).not.toHaveBeenCalled();
  });

  // 测试点：当前管理员不能通过管理接口移除自己的权限或封禁自身。
  // 预置：operatorId 与 targetUserId 相同（7,7）的降权与封禁请求；
  // 步骤：分别调用 updateUser 与 updateUserStatus 并捕获异常；
  // 预期：均 409、无任何写库、revokeAll 未被调用（防止锁死唯一管理会话）。
  it("当前管理员不能通过管理接口移除自己的权限或封禁自身，避免把唯一管理会话锁死", async () => {
    const request = new AdminUserUpdateRequest();
    request.role = "USER";
    await expectStatus(service.updateUser(7, 7, request), 409);
    await expectStatus(service.updateUserStatus(7, 7, "BANNED"), 409);
    expect(executor.update).not.toHaveBeenCalled();
    expect(refreshTokenStore.revokeAll).not.toHaveBeenCalled();
  });

  // 测试点：封禁 mutation 在写库成功后必须撤销该用户的全部 refresh token。
  // 预置：update 放行；步骤：updateUserStatus(7, 8, "banned")；
  // 预期：存在 UPDATE cc_user SET status='BANNED' WHERE id=8 的调用，
  // 且 revokeAll(8) 被调用（封禁即踢会话）。
  it("封禁 mutation 写库成功后仍必须撤销该用户的全部 refresh token", async () => {
    await service.updateUserStatus(7, 8, "banned");

    expect(
      executor.update.mock.calls.some(
        ([sql, params]) =>
          String(sql) ===
            "UPDATE cc_user SET status = ?, updated_at = NOW() WHERE id = ?" &&
          (params as unknown[]).join(",") === "BANNED,8",
      ),
    ).toBe(true);
    expect(refreshTokenStore.revokeAll).toHaveBeenCalledWith(8);
  });

  // 测试点：事务必须标在执行 SQL 的 owning service 上，facade 转发方法不承担事务。
  // 预置：transaction 侦听 + 各 owning service 的正常编排；
  // 步骤：依次直调 note/audit/mutation 服务与 facade 转发；
  // 预期：四次 owning 调用各开启一次事务（共 4 次），facade 转发再 +1 次
  // 且实际由 noteService 执行（spy 验证参数透传）。
  it("事务必须标在执行 SQL 的 owning service 上，facade 转发方法本身不承担事务", async () => {
    const transactionSpy = executor.transaction;

    await noteService.updateNoteStatus(91, "APPROVED");
    expect(transactionSpy).toHaveBeenCalledTimes(1);

    executor.queryForList.mockResolvedValueOnce([
      { target_type: "NOTE", target_id: 91 },
    ]);
    await auditService.reviewAuditTask(41, 7, "approve", "looks good");
    expect(transactionSpy).toHaveBeenCalledTimes(2);

    await mutationService.updateUserStatus(7, 8, "BANNED");
    expect(transactionSpy).toHaveBeenCalledTimes(3);

    const request = new AdminUserUpdateRequest();
    request.nickname = "x";
    executor.queryForList.mockResolvedValueOnce([detailRow(8, "x")]);
    const detail = await mutationService.updateUser(7, 8, request);
    expect(detail.id).toBe(8);
    expect(transactionSpy).toHaveBeenCalledTimes(4);

    const noteSpy = vi.spyOn(noteService, "updateNoteStatus");
    await service.updateNoteStatus(91, "APPROVED");
    expect(noteSpy).toHaveBeenCalledTimes(1);
    expect(noteSpy).toHaveBeenCalledWith(91, "APPROVED");
    expect(transactionSpy).toHaveBeenCalledTimes(5);
  });
});

function detailRow(id: number, nickname: string): Record<string, unknown> {
  return {
    id,
    nickname,
    email: null,
    phone: null,
    avatar_url: null,
    bio: null,
    gender: "UNKNOWN",
    role: "USER",
    status: "ACTIVE",
    created_at: new Date("2026-07-01T08:00:00Z"),
    updated_at: new Date("2026-07-02T08:00:00Z"),
    last_active_at: null,
    note_count: 0,
    follower_count: 0,
    following_count: 0,
    like_received_count: 0,
  };
}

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
    hgetall: vi.fn(),
    hget: vi.fn(),
    get: vi.fn(),
    del: vi.fn(),
    hset: vi.fn(),
    eval: vi.fn(),
    llen: vi.fn(),
    keys: vi.fn(),
    sadd: vi.fn(),
    zrevrange: vi.fn(),
  };
}

async function expectStatus(
  promise: Promise<unknown>,
  status: number,
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ status });
}
