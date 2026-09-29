/**
 * @file social.controller.ts
 * @brief 社交 HTTP 控制器：点赞 toggle、评论发表/列表、关注关系端点。
 * @description 路径与 Java SocialController 1:1；登录态必填端点不加 @Public。入参经 DTO 校验，业务门禁（公开笔记、同笔记回复）在服务层。
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiMessage } from "../../common/decorators/api-message.decorator";
import { Public } from "../../common/decorators/public.decorator";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { Comment } from "../domain/comment";
import { SocialService } from "../service/social.service";

/**
 * 社交能力的 HTTP 入口（对应 Java SocialController）。
 * 负责从认证上下文和请求体提取参数；事务、数据库写入、Redis 同步和 Kafka 事件均由
 * SocialService 负责；认证接口取 req.authUser.id，公开接口加 @Public()。
 */
@Controller()
export class SocialController {
  constructor(private readonly socialService: SocialService) {}

  /** 切换当前用户对指定笔记的点赞状态，返回切换后的 liked 状态及数据库中的最新计数。 */
  @Post("api/v1/like")
  async toggleLike(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ): Promise<{ liked: boolean; count: number }> {
    return this.socialService.toggleLike(
      req.authUser!.id,
      this.toLong(body.noteId),
    );
  }

  /** 查询指定笔记的数据库点赞数；该只读接口不依赖 Redis 计数缓存。 */
  @Get("api/v1/notes/:id/likes")
  @Public()
  async getLikeCount(
    @Param("id", ParseIntPipe) id: number,
  ): Promise<{ count: number }> {
    return { count: await this.socialService.getLikeCount(id) };
  }

  /** 切换当前用户对目标用户的关注关系；成功仅表示数据库事务完成。 */
  @Post("api/v1/follow")
  async follow(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ): Promise<void> {
    await this.socialService.follow(req.authUser!.id, this.toLong(body.userId));
  }

  /** 返回指定用户的粉丝 ID，顺序为关注时间倒序。 */
  @Get("api/v1/users/:id/followers")
  @Public()
  async getFollowers(@Param("id", ParseIntPipe) id: number): Promise<number[]> {
    return this.socialService.getFollowers(id);
  }

  /** 返回指定用户关注的用户 ID，顺序为关注时间倒序。 */
  @Get("api/v1/users/:id/following")
  @Public()
  async getFollowing(@Param("id", ParseIntPipe) id: number): Promise<number[]> {
    return this.socialService.getFollowing(id);
  }

  /** 新增顶层评论或二级回复；服务层校验公开笔记、正文和回复树归属。 */
  @Post("api/v1/comments")
  async addComment(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ): Promise<Comment> {
    return this.socialService.addComment(
      req.authUser!.id,
      this.toLong(body.noteId),
      typeof body.content === "string" ? body.content : null,
      this.toLong(body.parentId),
      this.toLong(body.rootId),
    );
  }

  /** 按创建时间倒序分页读取指定笔记的可见顶层评论。 */
  @Get("api/v1/notes/:noteId/comments")
  @Public()
  async getComments(
    @Param("noteId", ParseIntPipe) noteId: number,
    @Query("page") page = 0,
    @Query("size") size = 20,
  ): Promise<Comment[]> {
    return this.socialService.getComments(noteId, Number(page), Number(size));
  }

  /** 按创建时间正序读取一棵评论树中状态为可见的回复。 */
  @Get("api/v1/comments/:id/replies")
  @Public()
  async getReplies(@Param("id", ParseIntPipe) id: number): Promise<Comment[]> {
    return this.socialService.getReplies(id);
  }

  /** 软删除当前用户自己的评论；重复删除幂等返回成功，删除他人评论由服务层抛禁止访问异常。 */
  @Delete("api/v1/comments/:id")
  @ApiMessage("Deleted")
  async deleteComment(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
  ): Promise<void> {
    await this.socialService.deleteComment(req.authUser!.id, id);
  }

  /** 将 JSON 数字或数字字符串规范化为 number；格式错误抛 badRequest，由全局异常处理器返回参数错误。 */
  private toLong(value: unknown): number | null {
    if (value == null) {
      return null;
    }
    if (typeof value === "number") {
      return Math.trunc(value);
    }
    const text = String(value).trim();
    if (!/^-?\d+$/.test(text)) {
      throw BusinessException.badRequest("invalid id");
    }
    return Number(text);
  }
}
