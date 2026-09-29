/**
 * @file feed.module.ts
 * @brief feed 模块装配：注册控制器、FeedService 与装配器，导入 recommend 协作服务。
 * @description 导入 RecommendModule 获得召回编排/排序/重排能力，导入 Note/User/Social 仓库供装配器批量查询；exports 暴露 FeedService。
 */
import { Module } from "@nestjs/common";
import { NoteModule } from "../note/note.module";
import { RecommendModule } from "../recommend/recommend.module";
import { SocialModule } from "../social/social.module";
import { UserModule } from "../user/user.module";
import { FeedController } from "./controller/feed.controller";
import { FeedItemAssembler } from "./service/feed-item-assembler";
import { FeedService } from "./service/feed.service";

/**
 * Feed 模块（对应 Java feed-module）。
 * 依赖 RecommendModule exports 的 RecallOrchestrator / RankingService / RerankService、
 * NoteModule exports 的 NoteRepository / NoteImageRepository、UserModule exports 的
 * UserRepository、SocialModule exports 的 LikeRepository / CommentRepository。
 */
@Module({
  imports: [RecommendModule, NoteModule, UserModule, SocialModule],
  controllers: [FeedController],
  providers: [FeedService, FeedItemAssembler],
  exports: [FeedService],
})
export class FeedModule {}
