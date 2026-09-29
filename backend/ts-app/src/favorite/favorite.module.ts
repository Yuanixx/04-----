/**
 * @file favorite.module.ts
 * @brief favorite 模块装配：注册控制器与服务并导出供社交模块复用。
 * @description 导入 InfraModule 与 NoteModule（复用 NoteRepository 做公开性复核）；exports 暴露 FavoriteService。
 */
import { Module } from "@nestjs/common";
import { NoteModule } from "../note/note.module";
import { FavoriteController } from "./controller/favorite.controller";
import { FavoriteService } from "./service/favorite.service";

/**
 * 收藏模块。FavoriteService 依赖 SQL_EXECUTOR / REDIS / KafkaPublisher（可选，全局
 * InfraModule 提供）与 NoteModule exports 的 NoteRepository；导出 FavoriteService
 * 供其他模块注入。
 */
@Module({
  // 依赖 NoteModule：FavoriteService 需要 NoteRepository 做公开笔记（APPROVED+PUBLIC）校验。
  imports: [NoteModule],
  // 收藏/收藏夹的全部 HTTP 路由入口。
  controllers: [FavoriteController],
  // 事务、advisory lock、Redis 同步与 Kafka 事件都在 FavoriteService 内完成。
  providers: [FavoriteService],
  // 导出 service 供其他模块（如互动/推荐相关模块）注入复用。
  exports: [FavoriteService],
})
export class FavoriteModule {}
