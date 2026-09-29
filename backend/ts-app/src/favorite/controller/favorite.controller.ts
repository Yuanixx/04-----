/**
 * @file favorite.controller.ts
 * @brief 收藏模块 HTTP 控制器：toggle/列表/删除/计数/收藏夹 CRUD 端点。
 * @description 路径与 Java FavoriteController 1:1（含 /api/v1 前缀）；登录态取 request.authUser.id，公开计数端点加 @Public。只委托 FavoriteService 并返回裸 data，分页经 PageResult 信封输出。
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiMessage } from "../../common/decorators/api-message.decorator";
import { Public } from "../../common/decorators/public.decorator";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { SpringPage } from "../../note/dto/spring-page";
import type { FavoriteFolder } from "../domain/favorite-folder";
import type { FavoriteListItem } from "../dto/favorite-list-item";
import { FavoriteListQueryDto } from "../dto/favorite-list.query";
import { CreateFolderDto, UpdateFolderDto } from "../dto/folder-request.dto";
import { FavoriteService } from "../service/favorite.service";

/**
 * 收藏业务的 HTTP 入口。负责从认证上下文和请求体提取参数；事务、数据库写入、Redis 同步
 * 和 Kafka 事件均由 FavoriteService 负责；认证接口取 req.authUser.id，公开接口加 @Public()。
 * 注意：文件夹的 DELETE 路由必须声明在 DELETE api/v1/favorites/:noteId 之前，
 * 否则 "folders/:id" 会被 ":noteId" 抢先匹配。
 */
@Controller()
export class FavoriteController {
  /** 构造器注入 FavoriteService；控制器无自身状态，全部业务规则与副作用都委托给服务层。 */
  constructor(private readonly favoriteService: FavoriteService) {}

  /** 切换当前用户对指定笔记的收藏状态，返回切换后的 favorited 状态及数据库中的最新计数。 */
  @Post("api/v1/favorites")
  async toggleFavorite(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ): Promise<{ favorited: boolean; count: number }> {
    // req.authUser 由全局 JwtAuthGuard 注入；本接口未加 @Public()，必然已登录，可用 ! 断言。
    // noteId/folderId 来自 JSON 请求体，可能是数字或数字字符串，统一经 toLong 规范化。
    return this.favoriteService.toggleFavorite(
      req.authUser!.id,
      this.toLong(body.noteId),
      this.toLong(body.folderId),
    );
  }

  /** 查询当前用户的收藏列表（只含 APPROVED+PUBLIC 笔记），按收藏时间倒序分页。 */
  @Get("api/v1/favorites")
  async getFavorites(
    @Req() req: Request,
    @Query() query: FavoriteListQueryDto,
  ): Promise<SpringPage<FavoriteListItem>> {
    // page/size 已由全局 ValidationPipe 按 FavoriteListQueryDto 校验（必须为整数），直接透传。
    return this.favoriteService.getFavorites(
      req.authUser!.id,
      query.page,
      query.size,
    );
  }

  /** 查询指定笔记的数据库收藏数；该只读接口不依赖 Redis 计数缓存。 */
  @Get("api/v1/notes/:id/favorites")
  @Public()
  async getFavoriteCount(
    @Param("id", ParseIntPipe) id: number,
  ): Promise<{ count: number }> {
    // 只读接口：直接读 PostgreSQL 事实表计数，绕过 Redis 缓存，作为强一致的核对口径。
    return { count: await this.favoriteService.getFavoriteCount(id) };
  }

  /** 创建收藏夹，HTTP 201；同用户重名由服务层返回 409。 */
  @Post("api/v1/favorites/folders")
  @HttpCode(HttpStatus.CREATED)
  async createFolder(
    @Req() req: Request,
    @Body() body: CreateFolderDto,
  ): Promise<FavoriteFolder> {
    // description/isPublic 未提供时归一化为 null，由服务层决定落库默认值（is_public=false）。
    return this.favoriteService.createFolder(
      req.authUser!.id,
      body.name,
      body.description ?? null,
      body.isPublic ?? null,
    );
  }

  /** 返回当前用户的收藏夹列表（含 user_favorite 实时 COUNT 的 note_count）。 */
  @Get("api/v1/favorites/folders")
  async getFolders(@Req() req: Request): Promise<FavoriteFolder[]> {
    return this.favoriteService.getFolders(req.authUser!.id);
  }

  /** 更新当前用户自己的收藏夹；文件夹不存在或不属于当前用户返回 404。 */
  @Put("api/v1/favorites/folders/:id")
  async updateFolder(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
    @Body() body: UpdateFolderDto,
  ): Promise<FavoriteFolder> {
    // name 用 ?? null 把 undefined 归一为 null（服务层视为"不更新"）；description/isPublic
    // 保留三态语义：undefined=不更新、null=清空、具体值=覆盖，由服务层动态拼装 SET。
    return this.favoriteService.updateFolder(
      req.authUser!.id,
      id,
      body.name ?? null,
      body.description,
      body.isPublic,
    );
  }

  /** 删除当前用户自己的收藏夹，并把该文件夹下的 user_favorite.folder_id 重置为 0（事务内）。 */
  @Delete("api/v1/favorites/folders/:id")
  @ApiMessage("Deleted")
  async deleteFolder(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
  ): Promise<void> {
    // 删除文件夹是写操作：事务内同时把夹内收藏关系挪回默认收藏夹，细节在服务层保证。
    await this.favoriteService.deleteFolder(req.authUser!.id, id);
  }

  /** 移除当前用户对指定笔记的收藏；重复删除幂等返回成功。 */
  @Delete("api/v1/favorites/:noteId")
  @ApiMessage("Deleted")
  async removeFavorite(
    @Req() req: Request,
    @Param("noteId", ParseIntPipe) noteId: number,
  ): Promise<void> {
    // 服务层对"本来就没收藏"的情况幂等处理，重复调用同样返回成功且无副作用。
    await this.favoriteService.removeFavorite(req.authUser!.id, noteId);
  }

  /** 将 JSON 数字或数字字符串规范化为 number；格式错误抛 badRequest，由全局异常处理器返回参数错误。 */
  private toLong(value: unknown): number | null {
    // null/undefined 视为"未提供"，返回 null 让服务层走默认收藏夹（folder_id=0）逻辑。
    if (value == null) {
      return null;
    }
    // JSON 数字直接截断小数（如 11.0 → 11），容忍客户端把 ID 序列化为浮点的情况。
    if (typeof value === "number") {
      return Math.trunc(value);
    }
    // 其余按字符串处理：必须整体是"可选负号 + 纯数字"，否则拒绝，防止隐式转换出 NaN。
    const text = String(value).trim();
    if (!/^-?\d+$/.test(text)) {
      throw BusinessException.badRequest("invalid id");
    }
    // 正则已保证格式，Number 转换必然安全；超安全整数范围的极端值由数据库层兜底。
    return Number(text);
  }
}
