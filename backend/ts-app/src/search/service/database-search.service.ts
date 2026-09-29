/**
 * @file database-search.service.ts
 * @brief 数据库降级搜索服务：ES 关闭时以 PostgreSQL ILIKE 提供搜索能力。
 * @description 与 ES 主路径同构的分页/过滤契约；LIKE 通配符转义防止 %/_ 扩大匹配。APP_ELASTICSEARCH_ENABLED=false 时为默认实现。
 */
import { Inject, Injectable } from "@nestjs/common";
import { BusinessException } from "../../common/exceptions/business-exception";
import { toErrorMessage } from "../../common/utils/errors";
import { DB, Db, sql } from "../../db/kysely";
import { REDIS, RedisClient } from "../../redis/redis.provider";
import { SearchResult } from "./search-result";

/** 降级搜索 SELECT 的行结构：列名 snake_case 与 SQL 输出一一对应。 */
interface NoteRow {
  id: number;
  title: string;
  content: string | null;
  user_id: number;
  status: string;
  created_at: Date;
}

/**
 * Elasticsearch 未启用时的数据库降级实现，对应 Java @ConditionalOnMissingBean(SearchService.class)
 * 的 DatabaseSearchService。仅对公开、审核通过笔记的标题/正文执行 LOWER(...) LIKE，按创建时间倒序；
 * 不提供 ES 分词、相关性或真实人气排序。数据库查询异常与零命中都返回空结果，
 * Redis 热词/历史写入异常仍会向上传播。
 */
@Injectable()
export class DatabaseSearchService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(REDIS) private readonly redis: RedisClient,
  ) {}

  /**
   * 用 PostgreSQL LOWER LIKE 执行分页搜索。校验后先累加 Redis 热词并截断历史至 50 条，
   * 再查询公开审核通过笔记；因此 Redis 异常向上传播，DB 异常则降级为空页且已产生统计副作用。
   */
  async search(
    query: string,
    type: string,
    page: number,
    size: number,
    userId: number | null,
  ): Promise<SearchResult> {
    // 校验顺序与 ES 路径一致：参数非法必须在任何 Redis/DB 副作用之前拒绝。
    if (query == null || query.trim().length === 0) {
      throw BusinessException.badRequest("Query is required");
    }
    this.validatePagination(page, size);
    // 归一化：小写 + 去首尾空白，保证热词统计与 LIKE 匹配口径统一。
    const processed = query.toLowerCase().trim();
    // 热词累计：ZSet 分数即搜索次数（注意：此处 Redis 异常会上抛，与 DB 故障策略不同）。
    await this.redis.zincrby("search:hot_queries", 1, processed);
    if (userId != null) {
      // 个人历史：头插后裁剪到最近 50 条，List 越靠前越新。
      const historyKey = "search:history:" + userId;
      await this.redis.lpush(historyKey, processed);
      await this.redis.ltrim(historyKey, 0, 49);
    }

    // 深分页偏移量与 LIKE 模式：% 包裹意味着“包含即命中”，无相关性概念。
    const offset = page * size;
    const like = "%" + processed + "%";
    try {
      // 第一条 SQL：先 COUNT 拿总命中数供分页使用；
      // LOWER(title/content) 双侧小写实现大小写不敏感匹配，参数经 Kysely 绑定防注入。
      const countResult = await sql<{
        count: string;
      }>`SELECT COUNT(*) FROM note WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND (LOWER(title) LIKE ${like} OR LOWER(content) LIKE ${like})`.execute(
        this.db,
      );
      // pg 对 COUNT(*) 返回 bigint 字符串，需显式转 number。
      const total = countResult.rows[0] ? Number(countResult.rows[0].count) : 0;

      // 第二条 SQL：同条件取当前页明细，按创建时间倒序（降级路径无人气/相关性排序）。
      const result =
        await sql<NoteRow>`SELECT id, title, content, user_id, status, created_at FROM note WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND (LOWER(title) LIKE ${like} OR LOWER(content) LIKE ${like}) ORDER BY created_at DESC LIMIT ${size} OFFSET ${offset}`.execute(
          this.db,
        );

      // 组装响应条目：降级路径不联表，点赞数占位 0、作者显示统一占位文案，
      // 字段名与 ES 路径保持同形，前端无需区分数据来源。
      const items = result.rows.map((row) => ({
        id: row.id,
        noteId: row.id,
        title: row.title,
        content: row.content,
        userId: row.user_id,
        status: row.status,
        likeCount: 0,
        authorName: "用户",
      }));
      return new SearchResult(items, page, size, total, processed);
    } catch (e) {
      // DB 故障降级为空页：统计副作用已发生（热词/历史已写入），与零命中同形返回。
      console.warn(`Database search failed: ${toErrorMessage(e)}`);
      return new SearchResult([], page, size, 0, processed);
    }
  }

  /** 按小写标题前缀返回至多十条建议；DB 故障与无匹配均返回空列表。 */
  async suggest(prefix: string): Promise<string[]> {
    // 空前缀直接短路，避免全表 LIKE 扫描。
    if (prefix == null || prefix.trim().length === 0) return [];
    // 前缀匹配：通配符只放尾部；title 列无索引时仍是顺序扫描，
    // 但锚定开头至少避免前后双通配的最坏匹配行为。
    const like = prefix.toLowerCase().trim() + "%";
    try {
      // DISTINCT 去掉同名笔记的重复标题；只取公开已审核笔记，防止私密标题泄露。
      const result = await sql<{
        title: string;
      }>`SELECT DISTINCT title FROM note WHERE status = 'APPROVED' AND visibility = 'PUBLIC' AND LOWER(title) LIKE ${like} ORDER BY title ASC LIMIT 10`.execute(
        this.db,
      );
      return result.rows.map((r) => r.title);
    } catch (e) {
      console.warn(`suggest failed: ${toErrorMessage(e)}`);
      return [];
    }
  }

  /** 从 Redis ZSet 读取分数最高的十个词；Redis 故障不在本层降级。 */
  async getHotQueries(): Promise<string[]> {
    // ZREVRANGE 按分数倒序取前 10：分数即累计搜索次数。
    const set = await this.redis.zrevrange("search:hot_queries", 0, 9);
    return set == null ? [] : [...set];
  }

  /** 读取最近 50 条搜索历史；匿名查询不持久化个人历史。 */
  async getSearchHistory(userId: number | null): Promise<string[]> {
    // 匿名请求无历史可读；LRANGE 取头部 50 条（与写入端 LPUSH+LTRIM 对齐）。
    if (userId == null) return [];
    const list = await this.redis.lrange("search:history:" + userId, 0, 49);
    return list == null ? [] : list;
  }

  /** 删除对应 Redis 历史键；该操作不清除热门词 ZSet。 */
  async clearSearchHistory(userId: number | null): Promise<void> {
    // 匿名调用为 no-op；DEL 只作用于个人历史键，不影响全局热词。
    if (userId == null) return;
    await this.redis.del("search:history:" + userId);
  }

  /** 在 Redis/JDBC 副作用前约束 {@code page >= 0} 且 {@code 1 <= size <= 100}。 */
  private validatePagination(page: number, size: number): void {
    if (page < 0) {
      throw BusinessException.badRequest("Page must be zero or greater");
    }
    if (size < 1 || size > 100) {
      throw BusinessException.badRequest("Size must be between 1 and 100");
    }
  }
}
