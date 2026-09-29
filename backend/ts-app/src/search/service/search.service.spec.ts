import { describe, expect, it, vi } from "vitest";
import { RedisClient } from "../../redis/redis.provider";
import { createRedisMock } from "../../test-utils/redis-mock";
import { ElasticsearchClient } from "../config/elasticsearch-client";
import { NoteDocument } from "../domain/note-document";
import { NoteSearchRepository } from "../repository/note-search-repository";
import { SearchService } from "./search.service";

/**
 * Elasticsearch 搜索、建议缓存及索引写边界测试。检查查询 DSL 的可见性与排序约束，
 * 并覆盖 Redis 缓存故障、ES repository 异常传播和不可见文档驱逐行为，
 * 与 Java SearchServiceTest 一一对应。
 */
describe("SearchService", () => {
  function createService() {
    // Redis mock：显式 stub 本服务用到的四个命令，便于逐个验证调用与故障注入。
    const redis = Object.assign(createRedisMock(), {
      zincrby: vi.fn(async () => "1"),
      ltrim: vi.fn(async () => "OK"),
      zrevrange: vi.fn<() => Promise<string[]>>(async () => []),
      zadd: vi.fn<() => Promise<number>>(async () => 1),
    });
    // ES 仓储与客户端均为最小 mock：只暴露被测方法。
    const repository = { save: vi.fn(), deleteById: vi.fn() };
    const esClient = { search: vi.fn() };
    const service = new SearchService(
      redis as unknown as RedisClient,
      repository as unknown as NoteSearchRepository,
      esClient as unknown as ElasticsearchClient,
    );
    return { redis, repository, esClient, service };
  }

  // 测试点：非法分页（page<0 或 size=0）应在任何 Redis/ES 副作用之前被拒绝。
  // 预置：全部协作为 mock；步骤：分别以 page=-1 与 size=0 调用 search；
  // 预期：reject 消息含 "Page"/"Size"、zincrby 与 esClient.search 均未被调用。
  it("invalid pagination is rejected before redis or elasticsearch side effects", async () => {
    const { redis, esClient, service } = createService();

    await expect(service.search("java", "note", -1, 20, 7)).rejects.toThrow(
      "Page",
    );
    await expect(service.search("java", "note", 0, 0, 7)).rejects.toThrow(
      "Size",
    );

    expect(redis.zincrby).not.toHaveBeenCalled();
    expect(esClient.search).not.toHaveBeenCalled();
  });

  // 测试点：搜索排序应锁定 相关性>点赞>评论>时间，filter 锁定 APPROVED+PUBLIC。
  // 预置：ES 返回空命中；步骤：以 " Java "（带空白）搜索；
  // 预期：sort 数组四层顺序精确匹配、filter 恰为两条 term、
  // 归一化后的 "java" 计入热词 zincrby。
  it("search ranks highest relevance before popularity and freshness", async () => {
    const { redis, esClient, service } = createService();
    esClient.search.mockResolvedValue({
      hits: { total: { value: 0, relation: "eq" }, hits: [] },
    });

    await service.search(" Java ", "note", 0, 20, 7);

    expect(esClient.search).toHaveBeenCalledTimes(1);
    const args = esClient.search.mock.calls[0][0];
    expect(args.sort).toEqual([
      { _score: { order: "desc" } },
      { likeCount: { order: "desc" } },
      { commentCount: { order: "desc" } },
      { createdAt: { order: "desc" } },
    ]);
    expect(args.query.bool.filter).toEqual([
      { term: { status: "APPROVED" } },
      { term: { visibility: "PUBLIC" } },
    ]);
    // 查询词归一化后计入热词。
    expect(redis.zincrby).toHaveBeenCalledWith("search:hot_queries", 1, "java");
  });

  // 测试点：匿名搜索只应进全局热词，不写个人历史，读史/清史均为空操作。
  // 预置：userId=null；步骤：搜索后读历史并清空；
  // 预期：zincrby 写入热词、lpush 未被调用、getSearchHistory 返回 []、
  // clearSearchHistory 不触发 del。
  it("anonymous search contributes only to aggregate hot queries", async () => {
    const { redis, esClient, service } = createService();
    esClient.search.mockResolvedValue({ hits: { total: 0, hits: [] } });

    await service.search("java", "note", 0, 20, null);

    expect(redis.zincrby).toHaveBeenCalledWith("search:hot_queries", 1, "java");
    expect(redis.lpush).not.toHaveBeenCalled();
    await expect(service.getSearchHistory(null)).resolves.toEqual([]);
    await service.clearSearchHistory(null);
    expect(redis.del).not.toHaveBeenCalled();
  });

  // 测试点：建议查询的 filter 必须与主搜索一致（APPROVED+PUBLIC）。
  // 预置：热词为空 + ES 空命中；步骤：suggest("ja")；
  // 预期：esClient.search 恰一次且 filter 恰为两条可见性 term。
  it("suggestions only query approved public notes", async () => {
    const { redis, esClient, service } = createService();
    redis.zrevrange.mockResolvedValue([]);
    esClient.search.mockResolvedValue({ hits: { total: 0, hits: [] } });

    await service.suggest("ja");

    expect(esClient.search).toHaveBeenCalledTimes(1);
    const args = esClient.search.mock.calls[0][0];
    expect(args.query.bool.filter).toEqual([
      { term: { status: "APPROVED" } },
      { term: { visibility: "PUBLIC" } },
    ]);
  });

  // 测试点：建议缓存读失败时应降级继续查询 ES，不阻断主链路。
  // 预置：zrevrange 拒绝（"redis offline"）+ ES 空命中；
  // 步骤：suggest("ja")；
  // 预期：resolve 为 []、esClient.search 恰一次。
  it("suggest cache read failure falls back to elasticsearch", async () => {
    const { redis, esClient, service } = createService();
    redis.zrevrange.mockRejectedValue(new Error("redis offline"));
    esClient.search.mockResolvedValue({ hits: { total: 0, hits: [] } });

    await expect(service.suggest("ja")).resolves.toEqual([]);

    expect(esClient.search).toHaveBeenCalledTimes(1);
  });

  // 测试点：建议缓存写失败时不应影响本次已取得的 ES 结果返回。
  // 预置：ES 返回一条 "Java" 命中 + zadd 拒绝；
  // 步骤：suggest("ja")；
  // 预期：resolve 为 ["Java"]（缓存写失败被吞）。
  it("suggest cache write failure still returns elasticsearch results", async () => {
    const { redis, esClient, service } = createService();
    redis.zrevrange.mockResolvedValue([]);
    esClient.search.mockResolvedValue({
      hits: { total: 1, hits: [{ _source: { title: "Java" }, _score: 1 }] },
    });
    redis.zadd.mockRejectedValue(new Error("redis offline"));

    await expect(service.suggest("ja")).resolves.toEqual(["Java"]);
  });

  // 测试点：indexNote 对非 PUBLIC 文档应走删除分支驱逐旧快照，绝不写入索引。
  // 预置：visibility=PRIVATE 的文档；步骤：indexNote；
  // 预期：deleteById(42) 被调用、save 未被调用。
  it("index boundary evicts non public documents instead of saving them", async () => {
    const { repository, service } = createService();
    const privateDocument = {
      id: 42,
      status: "APPROVED",
      visibility: "PRIVATE",
    } as NoteDocument;

    await service.indexNote(privateDocument);

    expect(repository.deleteById).toHaveBeenCalledWith(42);
    expect(repository.save).not.toHaveBeenCalled();
  });

  // 测试点：save 异常必须原样上抛，让 Kafka 消费边界触发 DLQ。
  // 预置：PUBLIC 文档 + save 拒绝；步骤：indexNote 并捕获异常；
  // 预期：reject 消息为原始 "elasticsearch offline"（本层不吞不改）。
  it("repository save failure propagates to the event boundary", async () => {
    const { repository, service } = createService();
    repository.save.mockRejectedValue(new Error("elasticsearch offline"));
    const publicDocument = {
      id: 42,
      status: "APPROVED",
      visibility: "PUBLIC",
    } as NoteDocument;

    await expect(service.indexNote(publicDocument)).rejects.toThrow(
      "elasticsearch offline",
    );
  });

  // 测试点：deleteById 异常同样应向上传播，不在此层吞掉。
  // 预置：deleteById 拒绝；步骤：deleteNote(42) 并捕获异常；
  // 预期：reject 消息为原始 "elasticsearch offline"。
  it("repository delete failure propagates to the event boundary", async () => {
    const { repository, service } = createService();
    repository.deleteById.mockRejectedValue(new Error("elasticsearch offline"));

    await expect(service.deleteNote(42)).rejects.toThrow(
      "elasticsearch offline",
    );
  });
});
