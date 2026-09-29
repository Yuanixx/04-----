/**
 * @file social.module.ts
 * @brief social 模块装配：控制器、服务与三个仓库的注册导出。
 * @description 导入 NoteModule 复用公开性复核；exports 暴露 SocialService 与仓库供 feed/profile 统计复用。
 */
import { Module } from "@nestjs/common";
import { NoteModule } from "../note/note.module";
import { SocialController } from "./controller/social.controller";
import { CommentRepository } from "./repository/comment.repository";
import { FollowRepository } from "./repository/follow.repository";
import { LikeRepository } from "./repository/like.repository";
import { SocialService } from "./service/social.service";

/**
 * 社交模块（对应 Java social-module）。
 * SocialService 依赖 SQL_EXECUTOR / REDIS / KafkaPublisher（可选，全局 InfraModule 提供）
 * 与 NoteModule exports 的 NoteRepository；导出 CommentRepository / LikeRepository /
 * FollowRepository / SocialService 供 feed 模块注入批量计数与社交查询。
 */
@Module({
  imports: [NoteModule],
  controllers: [SocialController],
  providers: [
    SocialService,
    CommentRepository,
    FollowRepository,
    LikeRepository,
  ],
  exports: [CommentRepository, LikeRepository, FollowRepository, SocialService],
})
export class SocialModule {}
