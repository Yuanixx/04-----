/**
 * @file search.service.ts
 * @brief 搜索核心服务：DSL 构建（四层排序+可见性 filter）、建议缓存与索引写边界。
 * @description 排序锁定 相关性>点赞>评论>时间，filter 锁定 APPROVED+PUBLIC。热词 zincrby 归一化后计入；建议缓存读写失败均降级不阻断主链路。indexNote 对非 PUBLIC 文档走删除分支驱逐旧快照；repository 异常原样上抛给 Kafka 边界触发 DLQ。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import {
  ELASTICSEARCH_CLIENT,
  ElasticsearchClient,
} from "../config/elasticsearch-client";
import { NoteDocument } from "../domain/note-document";
import { NoteSearchRepository } from "../repository/note-search-repository";
import { DatabaseSearchService } from "./database-search.service";
import { SearchResult } from "./search-result";

export { SearchResult } from "./search-result";

/**
 * Elasticsearch 搜索实现，对应 Java @ConditionalOnProperty(app.elasticsearch.enabled=true)
 * 的 SearchService。ES client 通过可空 provider 注入：enabled=false 时 client 为 null，
 * 本服务运行时回退 DatabaseSearchService。Redis 记录热门词、搜索历史和建议缓存；
 * Redis 写入失败只记录警告，不阻断搜索主链路。ES 搜索失败则返回与
 * “零命中”同形的空结果，调用方需要结合日志/健康状态区分依赖故障。
 */
@Injectable()
export class SearchService {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly noteSearchRepository: NoteSearchRepository,
    @Inject(ELASTICSEARCH_CLIENT)
    private readonly esClient: ElasticsearchClient | null,
    @Inject(DatabaseSearchService)
    private readonly dbSearch: DatabaseSearchService | null = null,
  ) {}

  /** ES 是否启用（esClient 非 null）；控制器据此选择 ES 或 DB 降级路径。 */
  isEsEnabled(): boolean {
    return this.esClient != null;
  }

  /**
   * 笔记搜索。做四件事：记热门查询词、记用户搜索历史、ES 多字段检索、组装结果。
   * 字段加权写在 query 里（title 2.0 / tags 1.5 / content 1.0），让标题命中权重最高。
   * 排序按 _score → likeCount → commentCount → createdAt，相关性为主、人气和新鲜度为辅。
   * 只搜 status=APPROVED 且 visibility=PUBLIC 的笔记，草稿、拒绝、删除和私密内容均不返回。
   * ES 异常时返回空结果。热门词和历史先写 Redis，Redis 写入失败只记录警告，不阻断搜索。
   */
  async search(
    query: string,
    type: string,
    page: number,
    size: number,
    userId: number | null,
  ): Promise<SearchResult> {
    // ES 未启用：整体转发数据库降级实现，保持对外行为一致。
    if (!this.esClient) {
      return this.fallbackSearch().search(query, type, page, size, userId);
    }
    // 参数校验先于一切副作用：空查询 400，非法分页同样 400。
    if (query == null || query.trim().length === 0) {
      throw BusinessException.badRequest("Query is required");
    }
    this.validatePagination(page, size);

    // 归一化查询词：小写 + 去空白，热词/历史/ES 检索三处口径统一。
    const processed = query.toLowerCase().trim();

    try {
      // ZSet 分数是查询累计次数，供热门词 Top N 查询使用。
      await this.redis.zincrby("search:hot_queries", 1, processed);

      // 个人历史只为认证用户保存；匿名查询仅进入不含主体标识的热门词聚合。
      if (userId != null) {
        const historyKey = "search:history:" + userId;
        await this.redis.lpush(historyKey, processed);
        await this.redis.ltrim(historyKey, 0, 49);
      }
    } catch (e) {
      console.warn(
        `Redis hot-query/history write failed, continuing search: ${toErrorMessage(e)}`,
      );
    }

    try {
      const response = await this.esClient.search({
        index: "notes",
        from: page * size,
        size,
        // 多级排序：相关性优先，人气（点赞/评论）与新鲜度依次打破平局。
        sort: [
          { _score: { order: "desc" } },
          { likeCount: { order: "desc" } },
          { commentCount: { order: "desc" } },
          { createdAt: { order: "desc" } },
        ],
        query: {
          bool: {
            // should 子句组：任一命中即召回，boost 决定贡献权重（标题 > 标签 > 正文）。
            should: [
              // 标题：ik_smart 查询分词后 match，权重 2.0 最高。
              { match: { title: { query: processed, boost: 2.0 } } },
              // 正文：基础权重 1.0，命中量大但相关性弱。
              { match: { content: { query: processed } } },
              // 标签：keyword 数组整体匹配某个标签值，权重 1.5 次于标题。
              { match: { tags: { query: processed, boost: 1.5 } } },
            ],
            // filter 不参与算分：硬过滤，杜绝未审核/私密笔记进入结果。
            filter: [
              { term: { status: "APPROVED" } },
              { term: { visibility: "PUBLIC" } },
            ],
            // 至少一个 should 命中，否则会退化成“全部文档过 filter”。
            minimum_should_match: 1,
          },
        },
      });

      // 兼容两种 total 形态：ES 7+ 为 {value, relation} 对象，旧网关可能给数字。
      const total =
        typeof response.hits.total === "number"
          ? response.hits.total
          : (response.hits.total?.value ?? 0);
      // 展开 _source 并附加 _score：前端可据此展示相关性或调试排序。
      const items = response.hits.hits.map((hit) => ({
        ...(hit._source as Record<string, unknown> | undefined),
        _score: hit._score ?? null,
      }));

      console.info(
        `Search: query=${processed}, type=${type}, results=${items.length}, total=${total}`,
      );

      return new SearchResult(items, page, size, total, processed);
    } catch (e) {
      // ES 故障不切换数据库：返回与零命中同形的空页，靠日志暴露依赖异常。
      console.warn(
        `ES search failed, falling back to empty: ${toErrorMessage(e)}`,
      );
      return new SearchResult([], page, size, 0, processed);
    }
  }

  /**
   * 搜索建议（输入联想）。先查 Redis 缓存（ZSet 倒序取 Top 10），命中直接返回；
   * 缓存没有就走 ES title 前缀查询，结果再回写 Redis 缓存 1 小时。
   * 前缀太短（<1 字符）直接返回空，避免空查询打爆 ES。
   */
  async suggest(prefix: string): Promise<string[]> {
    if (!this.esClient) {
      return this.fallbackSearch().suggest(prefix);
    }
    // 空前缀短路：既省一次 ES 往返，也避免 prefix 查询退化为全索引扫描。
    if (prefix == null || prefix.length < 1) return [];

    // Redis 只是建议缓存；缓存读取失败时仍应继续查询 ES，不能让可选缓存成为搜索入口的单点故障。
    const cacheKey = "search:suggest:" + prefix.toLowerCase();
    try {
      const cached = await this.redis.zrevrange(cacheKey, 0, 9);
      if (cached && cached.length > 0) return [...cached];
    } catch (e) {
      console.warn(
        `Redis suggest cache read failed, querying ES directly: ${toErrorMessage(e)}`,
      );
    }

    let suggestions: string[];
    try {
      const response = await this.esClient.search({
        index: "notes",
        // 联想最多返回 10 条候选标题。
        size: 10,
        query: {
          bool: {
            // prefix 前缀匹配 title：输入联想只需开头一致，不要求整词命中。
            must: [{ prefix: { title: prefix } }],
            // 与主搜索一致的可见性过滤，防止私密/未审核标题被联想出来。
            filter: [
              { term: { status: "APPROVED" } },
              { term: { visibility: "PUBLIC" } },
            ],
          },
        },
      });
      // Set 去重后截断 10 条：不同笔记可能同名，联想词不应重复出现。
      suggestions = [
        ...new Set(
          response.hits.hits
            .map((hit) => (hit._source as NoteDocument | undefined)?.title)
            .filter((t): t is string => t != null),
        ),
      ].slice(0, 10);
    } catch (e) {
      console.warn(`ES suggest failed: ${toErrorMessage(e)}`);
      return [];
    }

    try {
      // 回写缓存失败只影响后续命中率，本次已经取得的 ES 结果必须照常返回。
      for (const s of suggestions) {
        // ZSet 成员天然去重，分数统一 1（缓存无需排序语义）。
        await this.redis.zadd(cacheKey, 1, s);
      }
      // 统一 1 小时过期，防止冷门前缀长期占据内存。
      await this.redis.expire(cacheKey, 3600);
    } catch (e) {
      console.warn(`Redis suggest cache update failed: ${toErrorMessage(e)}`);
    }
    return suggestions;
  }

  /** 从 {@code search:hot_queries} ZSet 取累计次数最高的十个词；Redis 异常向 HTTP 边界传播。 */
  async getHotQueries(): Promise<string[]> {
    if (!this.esClient) {
      return this.fallbackSearch().getHotQueries();
    }
    // ZREVRANGE 分数倒序取 Top 10；key 不存在时返回空，仍兜底空数组。
    const queries = await this.redis.zrevrange("search:hot_queries", 0, 9);
    return queries ?? [];
  }

  /**
   * 从 {@code search:history:{userId}} List 读取最近 50 条；无内容返回空列表。
   * userId 为 null 时返回空列表；匿名查询不保存个人历史。
   */
  async getSearchHistory(userId: number | null): Promise<string[]> {
    if (!this.esClient) {
      return this.fallbackSearch().getSearchHistory(userId);
    }
    // 匿名请求直接返回空列表；LRANGE 头部 50 条与写入端 LPUSH+LTRIM 对齐。
    if (userId == null) return [];
    const history = await this.redis.lrange("search:history:" + userId, 0, 49);
    return history ?? [];
  }

  /** 删除 {@code search:history:{userId}} Redis 键；匿名调用为 no-op。 */
  async clearSearchHistory(userId: number | null): Promise<void> {
    if (!this.esClient) {
      return this.fallbackSearch().clearSearchHistory(userId);
    }
    // 匿名调用为 no-op；DEL 只删个人历史键，不影响全局热词统计。
    if (userId == null) return;
    await this.redis.del("search:history:" + userId);
  }

  /**
   * 保存 APPROVED + PUBLIC 文档；其他状态或可见性转为删除，保证旧 ES 快照不可继续检索。
   * repository 写异常不降级，向 Kafka 消费边界传播以触发 DLQ 与 ack 控制。
   */
  async indexNote(doc: NoteDocument): Promise<void> {
    // 残缺文档（无 ID）无法定位 _id，静默忽略以防坏快照打断消费循环。
    if (doc == null || doc.id == null) {
      return;
    }
    // 状态回退/私密化：转为删除旧文档，确保 ES 快照与数据库可见性一致。
    if (doc.status !== "APPROVED" || doc.visibility !== "PUBLIC") {
      await this.deleteNote(doc.id);
      return;
    }
    await this.noteSearchRepository.save(doc);
    console.debug(`Indexed note: id=${doc.id}`);
  }

  /** 按 ID 删除 ES 文档。删除异常向消费者传播并进入 DLQ；消费者只在 DLQ broker 确认成功后 ack 原消息。 */
  async deleteNote(noteId: number): Promise<void> {
    await this.noteSearchRepository.deleteById(noteId);
    console.debug(`Deleted note from index: id=${noteId}`);
  }

  /** ES 未启用时的运行时回退入口；无任何可用后端时与 Java 控制器一样拒绝启动。 */
  private fallbackSearch(): DatabaseSearchService {
    // 双保险：正常装配下 dbSearch 必然存在，缺失说明模块装配被破坏。
    if (!this.dbSearch) {
      throw new Error("No search backend available");
    }
    return this.dbSearch;
  }

  /** 在 Redis 热词/历史副作用和 ES 查询前校验页码非负、页大小位于 1 到 100。 */
  private validatePagination(page: number, size: number): void {
    // 页码非负：负数会让 ES from 计算出非法偏移。
    if (page < 0) {
      throw BusinessException.badRequest("Page must be zero or greater");
    }
    // 页大小上限 100：限制单次深翻页的资源消耗（ES max_result_window 保护）。
    if (size < 1 || size > 100) {
      throw BusinessException.badRequest("Size must be between 1 and 100");
    }
  }
}
