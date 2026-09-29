/**
 * @file note.controller.ts
 * @brief 笔记 HTTP 控制器：发布/编辑/详情/列表/删除/状态流转端点。
 * @description 路径与 Java NoteController 1:1；登录态从 request.authUser 取得，公开读取端点加 @Public。Query 参数经 DTO + 全局 pipe 校验（transform+whitelist），错误统一 400 VALIDATION_FAILED。
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { Public } from "../../common/decorators/public.decorator";
import { CreateNoteRequest } from "../dto/create-note.request";
import { NoteDetailResponse } from "../dto/note-detail-response";
import { NoteListQueryDto } from "../dto/note-list.query";
import type { SpringPage } from "../dto/spring-page";
import { toNoteListItem, type NoteListItem } from "../dto/note-list-item";
import { NoteService } from "../service/note.service";

/**
 * 笔记发布与查询接口（对应 Java NoteController）。发布依赖已认证主体；
 * 匿名读取只返回 APPROVED + PUBLIC，作者本人可读取自己的草稿或非公开内容。
 * 请求 DTO 的结构约束由 class-validator 执行，服务层仍负责规范化和业务校验。
 */
@Controller("api/v1/notes")
export class NoteController {
  constructor(private readonly noteService: NoteService) {}

  /**
   * 发布笔记 — POST /api/v1/notes（需认证），HTTP 201。
   * 返回结构与 Java 契约一致：Note 实体 camelCase 序列化（无统计列）。
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Req() req: Request,
    @Body() body: CreateNoteRequest,
  ): Promise<NoteListItem> {
    const userId = req.authUser!.id;
    const note = await this.noteService.createNote(
      userId,
      body.title,
      body.content ?? null,
      body.categoryId ?? null,
      body.visibility ?? null,
      body.tags ?? null,
      body.imageMaps(),
    );
    return toNoteListItem(note);
  }

  /**
   * 查询单条笔记 — GET /api/v1/notes/{id}（公开访问），返回包含已持久化图片和标签的详情。
   */
  @Get(":id")
  @Public()
  async get(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
  ): Promise<NoteDetailResponse> {
    const viewerId = req.authUser?.id ?? null;
    return this.noteService.getVisibleNoteDetail(id, viewerId);
  }

  /**
   * 查询用户笔记列表 — GET /api/v1/notes（公开访问），返回笔记分页。
   */
  @Get()
  @Public()
  async list(
    @Query() query: NoteListQueryDto,
    @Req() req: Request,
  ): Promise<SpringPage<NoteListItem>> {
    const viewerId = req.authUser?.id ?? null;
    return this.noteService.getVisibleUserNotes(
      query.userId,
      viewerId,
      query.page,
      query.size,
    );
  }
}
