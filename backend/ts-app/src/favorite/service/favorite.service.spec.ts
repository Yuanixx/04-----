import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../db/sql-executor";
import type { NoteRepository } from "../../note/repository/note.repository";
import type { RedisClient } from "../../redis/redis.provider";
import { createRedisMock } from "../../test-utils/redis-mock";
import { FavoriteService } from "./favorite.service";

/**
 * FavoriteService 单测：覆盖 toggle 添加/移除与计数、公开笔记门禁、folderId 归属校验、
 * 收藏列表过滤与分页、删除幂等、收藏夹 CRUD、collect_count 列维护、collect_event
 * 发送（含 Kafka 未装配时跳过）与 Redis 计数同步。
 */
describe("FavoriteService", () => {
  let executor: ReturnType<typeof createMockExecutor>;
  let redis: ReturnType<typeof createRedisMock>;
  let noteRepository: {
    findByIdAndStatusAndVisibility: ReturnType<typeof vi.fn>;
  };
  let kafka: { send: ReturnType<typeof vi.fn> };
  let service: FavoriteService;

  /** 为每个用例创建全新服务实例，避免 mock 状态和可选 Kafka 依赖在用例间泄漏。 */
  beforeEach(() => {
    executor = createMockExecutor();
    redis = createRedisMock();
    noteRepository = { findByIdAndStatusAndVisibility: vi.fn() };
    kafka = { send: vi.fn() };
    service = new FavoriteService(
      executor as unknown as SqlExecutor,
      redis as unknown as RedisClient,
      noteRepository as unknown as NoteRepository,
      kafka as never,
    );
  });

  // 公开笔记桩：满足 APPROVED+PUBLIC 门禁，供各用例复用。
  const publicNote = { id: 11, status: "APPROVED", visibility: "PUBLIC" };

  // ── toggle 收藏 ──

  // 测试点：toggleFavorite 在 folderId=null 且首次收藏时应写入默认收藏夹并同步计数。
  // 预置：公开笔记桩，事务内复核/advisory lock/已收藏数 0/最新数 1 依次编排；
  // 步骤：toggleFavorite(7, 11, null)；
  // 预期：favorited=true & count=1、INSERT 参数携带 folder_id=0、
  // collect_count+1、Redis 写标量 "1"、collect_event action=add。
  it("toggleFavorite adds a favorite with default folder and syncs count", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject
      .mockResolvedValueOnce(1) // in-tx public note check
      .mockResolvedValueOnce(1) // advisory lock
      .mockResolvedValueOnce(0) // existed count
      .mockResolvedValueOnce(1); // latest count
    executor.update.mockResolvedValue(1);

    const result = await service.toggleFavorite(7, 11, null);

    expect(result).toEqual({ favorited: true, count: 1 });
    const insertCall = executor.update.mock.calls[0];
    expect(String(insertCall[0])).toContain("INSERT INTO user_favorite");
    expect(insertCall[1]).toEqual([7, 11, 0]);
    expect(executor.update.mock.calls[1][1]).toEqual([11]);
    expect(String(executor.update.mock.calls[1][0])).toContain(
      "COALESCE(collect_count, 0) + 1",
    );
    expect(redis.set).toHaveBeenCalledWith("note:11:collect_count", "1");
    expect(kafka.send).toHaveBeenCalledWith(
      "collect_event",
      "11",
      '{"userId":7,"noteId":11,"action":"add"}',
    );
  });

  // 测试点：toggleFavorite 在已收藏状态下再次调用时应移除收藏且计数触底不为负。
  // 预置：公开笔记桩，已收藏数编排为 1、最新计数为 0；
  // 步骤：对同一 (7, 11) 再次 toggle；
  // 预期：favorited=false & count=0、执行 DELETE、递减 SQL 含 GREATEST 兜底、
  // Redis 写 "0"、collect_event action=remove。
  it("toggleFavorite removes an existing favorite and floors collect_count at zero", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject
      .mockResolvedValueOnce(1) // in-tx public note check
      .mockResolvedValueOnce(1) // advisory lock
      .mockResolvedValueOnce(1) // existed count
      .mockResolvedValueOnce(0); // latest count
    executor.update.mockResolvedValue(1);

    const result = await service.toggleFavorite(7, 11, null);

    expect(result).toEqual({ favorited: false, count: 0 });
    const deleteCall = executor.update.mock.calls[0];
    expect(String(deleteCall[0])).toContain("DELETE FROM user_favorite");
    const decrementCall = executor.update.mock.calls[1];
    expect(String(decrementCall[0])).toContain(
      "GREATEST(COALESCE(collect_count, 0) - 1, 0)",
    );
    expect(redis.set).toHaveBeenCalledWith("note:11:collect_count", "0");
    expect(kafka.send).toHaveBeenCalledWith(
      "collect_event",
      "11",
      '{"userId":7,"noteId":11,"action":"remove"}',
    );
  });

  // 测试点：toggleFavorite 在笔记不存在/待审/非公开时应以 404 拒绝且无副作用。
  // 预置：笔记桩返回 undefined，事务内复核同样返回空；
  // 步骤：调用 toggleFavorite 并捕获异常；
  // 预期：404 "Note not found"、事务被开启但没有任何写入、Kafka 不发送。
  it("toggleFavorite rejects notes outside the public approved boundary with 404", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(undefined);
    // toggleFavorite 的公开笔记复核已移入事务内（tx.queryForObject 返回空 → 404）。
    executor.queryForObject.mockResolvedValue(undefined);

    await expect(service.toggleFavorite(7, 11, null)).rejects.toMatchObject({
      status: 404,
      message: "Note not found",
    });
    // 复核失败发生在事务内，事务被调用但没有任何写入副作用。
    expect(executor.transaction).toHaveBeenCalled();
    expect(executor.update).not.toHaveBeenCalled();
    expect(kafka.send).not.toHaveBeenCalled();
  });

  // 测试点：toggleFavorite 在 folderId 不属于当前用户时应以 400 拒绝且不开事务。
  // 预置：公开笔记桩，folder 归属计数返回 0；
  // 步骤：携带 folderId=5 调用并捕获异常；
  // 预期：400 "Folder not found"，归属校验阶段短路，transaction 未被调用。
  it("toggleFavorite rejects a folderId not owned by the user with 400", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject.mockResolvedValueOnce(0); // folder ownership count

    await expect(service.toggleFavorite(7, 11, 5)).rejects.toMatchObject({
      status: 400,
      message: "Folder not found",
    });
    expect(executor.transaction).not.toHaveBeenCalled();
  });

  // 测试点：toggleFavorite 在 folderId 合法归属时应把该 folderId 写入 INSERT 参数。
  // 预置：归属计数返回 1，其余编排同首次收藏路径；
  // 步骤：携带 folderId=5 调用；
  // 预期：INSERT 参数为 [7, 11, 5]（而非默认收藏夹 0）。
  it("toggleFavorite stores the folderId when it belongs to the user", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject
      .mockResolvedValueOnce(1) // folder ownership count
      .mockResolvedValueOnce(1) // in-tx public note check
      .mockResolvedValueOnce(1) // advisory lock
      .mockResolvedValueOnce(0) // existed count
      .mockResolvedValueOnce(1); // latest count
    executor.update.mockResolvedValue(1);

    await service.toggleFavorite(7, 11, 5);

    expect(executor.update.mock.calls[0][1]).toEqual([7, 11, 5]);
  });

  // 测试点：advisory lock 的 key 应由 favorite namespace + userId/noteId 按 Java
  // long 哈希算法生成，保证跨语言加锁粒度一致。
  // 预置：公开笔记桩与全部查询放行；步骤：执行 toggle 后检查事务内第二个查询；
  // 预期：SQL 含 pg_advisory_xact_lock 且参数为 ["1009809984975"]。
  it("acquireRelationLock key matches the Java long hash algorithm for favorite namespace", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject.mockResolvedValue(1);
    executor.update.mockResolvedValue(1);

    await service.toggleFavorite(7, 11, null);

    // 事务内第一个查询是公开笔记复核，第二个才是 advisory lock。
    const lockCall = executor.queryForObject.mock.calls[1];
    expect(String(lockCall[0]).includes("pg_advisory_xact_lock")).toBe(true);
    expect(lockCall[1]).toEqual(["1009809984975"]);
  });

  // 测试点：toggleFavorite 在 Redis 同步失败时仍应成功返回并发送 collect_event。
  // 预置：正常收藏编排 + redis.set 拒绝（"redis down"）；
  // 步骤：执行 toggle 并观察结果与 Kafka 调用；
  // 预期：resolve 为 {favorited:true, count:1}（Redis 失败仅告警被吞）、
  // collect_event 照常发送。
  it("still sends collect_event and resolves when Redis sync fails", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject
      .mockResolvedValueOnce(1) // in-tx public note check
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);
    executor.update.mockResolvedValue(1);
    redis.set.mockRejectedValue(new Error("redis down"));

    await expect(service.toggleFavorite(7, 11, null)).resolves.toEqual({
      favorited: true,
      count: 1,
    });
    expect(kafka.send).toHaveBeenCalledWith(
      "collect_event",
      "11",
      '{"userId":7,"noteId":11,"action":"add"}',
    );
  });

  // 测试点：toggleFavorite 在 KafkaPublisher 未装配（null）时应降级告警且主流程成功。
  // 预置：以 null 构造服务实例 + 正常收藏编排 + console.warn 侦听；
  // 步骤：执行 toggle；
  // 预期：resolve 成功、Redis 计数照常写入、warn 消息含 "KafkaTemplate unavailable"。
  it("skips Kafka when publisher is not assembled and still succeeds", async () => {
    const noKafkaService = new FavoriteService(
      executor as unknown as SqlExecutor,
      redis as unknown as RedisClient,
      noteRepository as unknown as NoteRepository,
      null as never,
    );
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject
      .mockResolvedValueOnce(1) // in-tx public note check
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);
    executor.update.mockResolvedValue(1);
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    await expect(noKafkaService.toggleFavorite(7, 11, null)).resolves.toEqual({
      favorited: true,
      count: 1,
    });
    expect(redis.set).toHaveBeenCalledWith("note:11:collect_count", "1");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("KafkaTemplate unavailable"),
    );
    warnSpy.mockRestore();
  });

  // ── 收藏列表 ──

  // 测试点：getFavorites 在默认分页下应只返回 APPROVED+PUBLIC 笔记并按收藏时间倒序。
  // 预置：两行收藏记录桩 + 总数 2；
  // 步骤：getFavorites(7, 0, 20) 并检查 SQL 与映射；
  // 预期：SQL 含 JOIN note、APPROVED+PUBLIC 过滤与 LIMIT/OFFSET 参数 [7,20,0]，
  // Spring Page 元信息正确且首行字段完整映射（含 favoritedAt）。
  it("getFavorites filters to APPROVED+PUBLIC notes ordered by favorite time", async () => {
    executor.queryForList.mockResolvedValue([
      favoriteRow(11, new Date("2026-07-03T08:00:00Z")),
      favoriteRow(12, new Date("2026-07-01T08:00:00Z")),
    ]);
    executor.queryForObject.mockResolvedValueOnce(2);

    const page = await service.getFavorites(7, 0, 20);

    const listSql = String(executor.queryForList.mock.calls[0][0]);
    expect(listSql).toContain("JOIN note n ON n.id = f.note_id");
    expect(listSql).toContain("n.status='APPROVED' AND n.visibility='PUBLIC'");
    expect(listSql).toContain("ORDER BY f.created_at DESC LIMIT ? OFFSET ?");
    expect(executor.queryForList.mock.calls[0][1]).toEqual([7, 20, 0]);
    expect(page.totalElements).toBe(2);
    expect(page.totalPages).toBe(1);
    expect(page.last).toBe(true);
    expect(page.first).toBe(true);
    expect(page.content).toHaveLength(2);
    expect(page.content[0]).toMatchObject({
      id: 11,
      userId: 7,
      title: "t11",
      content: "c",
      visibility: "PUBLIC",
      status: "APPROVED",
      categoryId: 3,
      locationLat: null,
      locationLng: null,
      createdAt: "2026-07-01T08:00:00.000Z",
      updatedAt: "2026-07-02T08:00:00.000Z",
      favoritedAt: "2026-07-03T08:00:00.000Z",
    });
  });

  // 测试点：getFavorites 在 page=1&size=5 时应正确计算 OFFSET 与 totalPages。
  // 预置：单行结果桩 + 总数 6；
  // 步骤：getFavorites(7, 1, 5)；
  // 预期：SQL 参数 [7,5,5]、totalElements=6 → totalPages=2、first=false、
  // last=true、pageable.offset=5。
  it("getFavorites applies page offset and computes totalPages", async () => {
    executor.queryForList.mockResolvedValue([
      favoriteRow(11, new Date("2026-07-03T08:00:00Z")),
    ]);
    executor.queryForObject.mockResolvedValueOnce(6);

    const page = await service.getFavorites(7, 1, 5);

    expect(executor.queryForList.mock.calls[0][1]).toEqual([7, 5, 5]);
    expect(page.totalElements).toBe(6);
    expect(page.totalPages).toBe(2);
    expect(page.number).toBe(1);
    expect(page.size).toBe(5);
    expect(page.first).toBe(false);
    expect(page.last).toBe(true);
    expect(page.pageable.offset).toBe(5);
  });

  // ── 删除收藏 ──

  // 测试点：removeFavorite 在未收藏时应幂等成功且不触发任何副作用。
  // 预置：advisory lock 放行 + DELETE 影响行数 0；
  // 步骤：removeFavorite(7, 11)；
  // 预期：正常 resolve、仅一次 UPDATE、Redis 与 Kafka 均未被调用。
  it("removeFavorite is idempotent when nothing is favorited", async () => {
    executor.queryForObject.mockResolvedValueOnce(1); // advisory lock
    executor.update.mockResolvedValue(0); // nothing deleted

    await expect(service.removeFavorite(7, 11)).resolves.toBeUndefined();

    expect(executor.update).toHaveBeenCalledTimes(1);
    expect(redis.set).not.toHaveBeenCalled();
    expect(kafka.send).not.toHaveBeenCalled();
  });

  // 测试点：removeFavorite 在真正删除时应递减计数并同步 Redis 与 remove 事件。
  // 预置：advisory lock 放行、两次 UPDATE 各影响 1 行、最新计数 2；
  // 步骤：removeFavorite(7, 11)；
  // 预期：DELETE 参数 [7,11]、递减 SQL 含 GREATEST 兜底、Redis 写 "2"、
  // collect_event action=remove。
  it("removeFavorite deletes the row and sends remove side effects", async () => {
    executor.queryForObject
      .mockResolvedValueOnce(1) // advisory lock
      .mockResolvedValueOnce(2); // latest count
    executor.update.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await service.removeFavorite(7, 11);

    expect(executor.update.mock.calls[0][1]).toEqual([7, 11]);
    expect(String(executor.update.mock.calls[1][0])).toContain(
      "GREATEST(COALESCE(collect_count, 0) - 1, 0)",
    );
    expect(redis.set).toHaveBeenCalledWith("note:11:collect_count", "2");
    expect(kafka.send).toHaveBeenCalledWith(
      "collect_event",
      "11",
      '{"userId":7,"noteId":11,"action":"remove"}',
    );
  });

  // ── 公开计数 ──

  // 测试点：getFavoriteCount 对公开笔记应直接返回事实表 COUNT 而不读 Redis。
  // 预置：公开笔记桩 + 计数查询返回 5；
  // 步骤：getFavoriteCount(11)；
  // 预期：返回 5。
  it("getFavoriteCount returns the database count for a public note", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(publicNote);
    executor.queryForObject.mockResolvedValueOnce(5);

    await expect(service.getFavoriteCount(11)).resolves.toBe(5);
  });

  // 测试点：getFavoriteCount 对非公开/不存在笔记应一律 404。
  // 预置：笔记桩返回 undefined；
  // 步骤：调用并捕获异常；
  // 预期：404，防止通过计数接口探测内容可见性。
  it("getFavoriteCount hides non-public notes with 404", async () => {
    noteRepository.findByIdAndStatusAndVisibility.mockResolvedValue(undefined);

    await expect(service.getFavoriteCount(11)).rejects.toMatchObject({
      status: 404,
    });
  });

  // ── 收藏夹 ──

  // 测试点：createFolder 在同用户重名时应以 409 拒绝且不执行 INSERT。
  // 预置：重名检查计数返回 1；
  // 步骤：createFolder(7, "Travel", null, null) 并捕获异常；
  // 预期：409 "Folder name already exists"、queryForMap 未被调用（短路）。
  it("createFolder rejects a duplicate name with 409", async () => {
    executor.queryForObject.mockResolvedValueOnce(1);

    await expect(
      service.createFolder(7, "Travel", null, null),
    ).rejects.toMatchObject({
      status: 409,
      message: "Folder name already exists",
    });
    expect(executor.queryForMap).not.toHaveBeenCalled();
  });

  // 测试点：createFolder 在正常创建时应 trim 名称、默认 isPublic=false 并映射实体。
  // 预置：重名检查 0 + RETURNING 行桩；
  // 步骤：以 "  Travel  "（带空白）创建；
  // 预期：INSERT 参数 ["Travel", null, false]、返回 camelCase 实体
  // （isPublic=false、noteCount=0）。
  it("createFolder inserts and returns the folder with default isPublic=false", async () => {
    executor.queryForObject.mockResolvedValueOnce(0);
    executor.queryForMap.mockResolvedValueOnce({
      id: 5,
      user_id: 7,
      name: "Travel",
      description: null,
      cover_url: null,
      note_count: 0,
      is_public: false,
      created_at: new Date("2026-07-01T08:00:00Z"),
      updated_at: new Date("2026-07-01T08:00:00Z"),
    });

    const folder = await service.createFolder(7, "  Travel  ", null, null);

    expect(String(executor.queryForMap.mock.calls[0][0])).toContain(
      "INSERT INTO favorite_folder",
    );
    expect(executor.queryForMap.mock.calls[0][1]).toEqual([
      7,
      "Travel",
      null,
      false,
    ]);
    expect(folder).toMatchObject({
      id: 5,
      userId: 7,
      name: "Travel",
      isPublic: false,
      noteCount: 0,
    });
  });

  // 测试点：getFolders 应通过 LEFT JOIN user_favorite 聚合出真实 note_count。
  // 预置：单行文件夹桩（聚合列 note_count=3）；
  // 步骤：getFolders(7) 并检查 SQL 与映射；
  // 预期：SQL 含 LEFT JOIN 与 COUNT(uf.note_id)、参数 [7]、实体 noteCount=3。
  it("getFolders returns folders with a real note_count from user_favorite", async () => {
    executor.queryForList.mockResolvedValue([
      {
        id: 5,
        user_id: 7,
        name: "Travel",
        description: null,
        cover_url: null,
        is_public: true,
        created_at: new Date("2026-07-01T08:00:00Z"),
        updated_at: new Date("2026-07-01T08:00:00Z"),
        note_count: 3,
      },
    ]);

    const folders = await service.getFolders(7);

    const sql = String(executor.queryForList.mock.calls[0][0]);
    expect(sql).toContain("LEFT JOIN user_favorite uf ON uf.folder_id = ff.id");
    expect(sql).toContain("COUNT(uf.note_id) AS note_count");
    expect(executor.queryForList.mock.calls[0][1]).toEqual([7]);
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatchObject({
      id: 5,
      userId: 7,
      name: "Travel",
      isPublic: true,
      noteCount: 3,
    });
  });

  // 测试点：updateFolder 在文件夹不属于当前用户时应以 404 拒绝且不做更新。
  // 预置：归属查询返回 null；
  // 步骤：updateFolder(7, 5, "New", null, null) 并捕获异常；
  // 预期：404 "Folder not found"、仅一次归属查询、无第二次 UPDATE 查询。
  it("updateFolder rejects a folder not owned by the user with 404", async () => {
    executor.queryForMap.mockResolvedValueOnce(null);

    await expect(
      service.updateFolder(7, 5, "New", null, null),
    ).rejects.toMatchObject({
      status: 404,
      message: "Folder not found",
    });
    expect(executor.queryForMap).toHaveBeenCalledTimes(1);
  });

  // 测试点：updateFolder 在只传 name 时应仅更新 name（外加 updated_at）。
  // 预置：归属行桩 + 更新后 RETURNING 行桩；
  // 步骤：只传 name="Travel2" 调用；
  // 预期：SET 子句仅含 name 与 updated_at、参数 ["Travel2", 5]、
  // description/isPublic 不受影响。
  it("updateFolder only updates the provided fields", async () => {
    executor.queryForMap
      .mockResolvedValueOnce({
        id: 5,
        user_id: 7,
        name: "Travel",
        description: null,
        cover_url: null,
        note_count: 0,
        is_public: false,
        created_at: new Date("2026-07-01T08:00:00Z"),
        updated_at: new Date("2026-07-01T08:00:00Z"),
      })
      .mockResolvedValueOnce({
        id: 5,
        user_id: 7,
        name: "Travel2",
        description: null,
        cover_url: null,
        note_count: 0,
        is_public: false,
        created_at: new Date("2026-07-01T08:00:00Z"),
        updated_at: new Date("2026-07-02T08:00:00Z"),
      });

    const folder = await service.updateFolder(
      7,
      5,
      "Travel2",
      undefined,
      undefined,
    );

    const sql = String(executor.queryForMap.mock.calls[1][0]);
    expect(sql).toContain("SET name=?, updated_at=NOW()");
    expect(executor.queryForMap.mock.calls[1][1]).toEqual(["Travel2", 5]);
    expect(folder.name).toBe("Travel2");
  });

  // 测试点：deleteFolder 应在同一事务内完成删夹与 folder_id 重置，且顺序固定。
  // 预置：归属行桩 {id:5}；
  // 步骤：deleteFolder(7, 5) 后检查两条 UPDATE；
  // 预期：先 DELETE favorite_folder、再 UPDATE user_favorite SET folder_id=0，
  // 事务恰好开启一次。
  it("deleteFolder resets folder_id to 0 within the transaction", async () => {
    executor.queryForMap.mockResolvedValueOnce({ id: 5 });

    await service.deleteFolder(7, 5);

    expect(executor.update.mock.calls[0][0]).toBe(
      "DELETE FROM favorite_folder WHERE id=?",
    );
    expect(executor.update.mock.calls[0][1]).toEqual([5]);
    expect(executor.update.mock.calls[1][0]).toBe(
      "UPDATE user_favorite SET folder_id=0 WHERE folder_id=?",
    );
    expect(executor.update.mock.calls[1][1]).toEqual([5]);
    expect(executor.transaction).toHaveBeenCalledTimes(1);
  });

  // 测试点：deleteFolder 在文件夹不属于当前用户时应以 404 拒绝且不开事务。
  // 预置：归属查询返回 null；
  // 步骤：deleteFolder(7, 5) 并捕获异常；
  // 预期：404 "Folder not found"、transaction 未被调用。
  it("deleteFolder rejects a folder not owned by the user with 404", async () => {
    executor.queryForMap.mockResolvedValueOnce(null);

    await expect(service.deleteFolder(7, 5)).rejects.toMatchObject({
      status: 404,
      message: "Folder not found",
    });
    expect(executor.transaction).not.toHaveBeenCalled();
  });
});

/** 构造一条 user_favorite JOIN note 的查询行桩：snake_case 列名 + 指定的收藏时间。 */
function favoriteRow(id: number, favoritedAt: Date): Record<string, unknown> {
  return {
    id,
    user_id: 7,
    title: "t" + id,
    content: "c",
    visibility: "PUBLIC",
    status: "APPROVED",
    category_id: 3,
    location_lat: null,
    location_lng: null,
    created_at: new Date("2026-07-01T08:00:00Z"),
    updated_at: new Date("2026-07-02T08:00:00Z"),
    favorited_at: favoritedAt,
  };
}

/**
 * 构造最小化的 SqlExecutor mock：transaction 直接以内层 executor 充当 tx 执行回调
 * （不真正开事务），各查询方法由用例按序 mockResolvedValueOnce 编排返回值。
 */
function createMockExecutor() {
  const executor = {
    queryForObject: vi.fn(),
    queryForList: vi.fn(),
    queryForMap: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  };
  // mock 的事务实现：回调复用同一个 executor 作为 tx，使链式 mock 值在事务内同样生效。
  executor.transaction.mockImplementation(
    async (fn: (tx: SqlExecutor) => Promise<unknown>) =>
      fn(executor as unknown as SqlExecutor),
  );
  return executor;
}
