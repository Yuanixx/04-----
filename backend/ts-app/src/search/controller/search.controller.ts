/**
 * @file search.controller.ts
 * @brief 搜索 HTTP 控制器：搜索、建议、热词与个人历史的端点。
 * @description 路径与 Java SearchController 1:1；匿名请求 userId=null 直通（只进全局热词不写个人史）。分页契约校验先于任何 Redis/ES 副作用。
 */
import { Controller, Delete, Get, Query, Req } from "@nestjs/common";
import { Request } from "express";
import { Public } from "../../common/decorators/public.decorator";
import { SuggestQueryDto } from "../dto/suggest-query.dto";
import { SearchQueryDto } from "../dto/search-query.dto";
import { DatabaseSearchService } from "../service/database-search.service";
import { SearchResult, SearchService } from "../service/search.service";

/**
 * 搜索 HTTP 入口。ES 启用时优先使用 Elasticsearch 实现，否则使用数据库降级实现；
 * 两者都不存在则拒绝启动。控制器不做二次故障切换，因此已装配 ES 后的运行期异常遵循
 * SearchService 自身降级语义，不会自动改查 PostgreSQL。
 * 授权矩阵以 Java SecurityConfig 为准：GET /api/v1/search/** 匿名放行，DELETE /history 需 JWT。
 */
@Controller("api/v1/search")
export class SearchController {
  constructor(
    // ES 优先实现：enabled=false 时其内部 esClient 为 null，isEsEnabled() 返回 false。
    private readonly esSearch: SearchService,
    // 数据库降级实现：ES 关闭时的唯一可用搜索路径。
    private readonly dbSearch: DatabaseSearchService,
  ) {
    // 装配自检：两个后端都缺失属于模块装配错误，启动即失败优于运行期 500。
    if (!esSearch && !dbSearch) {
      throw new Error("No search backend available");
    }
  }

  /** 执行分页搜索并由后端记录 Redis 热词和历史；参数校验、ES 空结果降级及 PG 查询异常语义均由被选中的服务实现负责。 */
  @Get()
  @Public()
  async search(
    @Query() dto: SearchQueryDto,
    @Req() req: Request,
  ): Promise<SearchResult> {
    // JWT 守卫已把认证用户写入 request.authUser；匿名请求为 null，服务层据此跳过个人历史。
    const userId = req.authUser?.id ?? null;
    // 运行期按 ES 启用状态二选一；控制器不做二次故障切换（ES 异常由服务自身语义兜底）。
    if (this.esSearch.isEsEnabled()) {
      return this.esSearch.search(dto.q, dto.type, dto.page, dto.size, userId);
    }
    return this.dbSearch.search(dto.q, dto.type, dto.page, dto.size, userId);
  }

  /** 返回前缀建议；ES 路径可使用 Redis 缓存，数据库路径直接执行受可见性约束的 SQL。 */
  @Get("suggest")
  @Public()
  async suggest(@Query() dto: SuggestQueryDto): Promise<string[]> {
    // ES 路径带 Redis 缓存与 prefix 查询；DB 路径用 LOWER(title) LIKE 'prefix%' 近似。
    if (this.esSearch.isEsEnabled()) {
      return this.esSearch.suggest(dto.prefix);
    }
    return this.dbSearch.suggest(dto.prefix);
  }

  /** 从 Redis ZSet 返回按累计搜索次数倒排的热门查询词。 */
  @Get("hot")
  @Public()
  async hotQueries(): Promise<string[]> {
    // 热门词完全存于 Redis ZSet，两条路径最终读同一个 key，行为一致。
    if (this.esSearch.isEsEnabled()) {
      return this.esSearch.getHotQueries();
    }
    return this.dbSearch.getHotQueries();
  }

  /** 返回当前用户最近搜索历史；匿名请求读取不到个人历史（ES 与 DB 降级路径均为空/无副作用）。 */
  @Get("history")
  @Public()
  async history(@Req() req: Request): Promise<string[]> {
    // 匿名请求 userId 为 null：两条路径都会返回空列表且不产生副作用。
    const userId = req.authUser?.id ?? null;
    if (this.esSearch.isEsEnabled()) {
      return this.esSearch.getSearchHistory(userId);
    }
    return this.dbSearch.getSearchHistory(userId);
  }

  /** 删除当前用户历史且不影响热门词计数。 */
  @Delete("history")
  async clearHistory(@Req() req: Request): Promise<null> {
    // 未登录调用没有可删的历史，服务层按 no-op 处理；本方法无 @Public，仍需 JWT。
    const userId = req.authUser?.id ?? null;
    // 只删个人历史键；热门词 ZSet 是全局聚合，不受单个用户清除影响。
    if (this.esSearch.isEsEnabled()) {
      await this.esSearch.clearSearchHistory(userId);
    } else {
      await this.dbSearch.clearSearchHistory(userId);
    }
    // 返回裸 null，由全局 TransformInterceptor 包裹为标准响应结构。
    return null;
  }
}
