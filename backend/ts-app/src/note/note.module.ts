/**
 * @file note.module.ts
 * @brief note 模块装配：控制器、服务、仓库与存储实现的注册与导出。
 * @description 按 AppConfig 选择存储 Provider 注入 StorageService 令牌；exports 暴露 NoteService 与各仓库供 feed/admin/social/recommend 复用。
 */
import { Module } from "@nestjs/common";
import { Client } from "minio";
import { APP_CONFIG, AppConfig } from "../config/app-config";
import { KafkaPublisher } from "../kafka/kafka-publisher";
import { MediaController } from "./controller/media.controller";
import { NoteController } from "./controller/note.controller";
import {
  DEFAULT_SENSITIVE_WORDS,
  SENSITIVE_WORD_MATCHER,
  SensitiveWordMatcher,
  type SensitiveWordScanner,
} from "../moderation/sensitive-word";
import { AI_AUDIT_PROVIDER } from "../moderation/ai-audit/ai-audit.types";
import { AiAuditService } from "../moderation/ai-audit/ai-audit.service";
import { HeuristicAiAuditProvider } from "../moderation/ai-audit/heuristic-ai-audit.provider";
import { NoteImageRepository } from "./repository/note-image.repository";
import { NoteTagRepository } from "./repository/note-tag.repository";
import { NoteRepository } from "./repository/note.repository";
import { NoteService } from "./service/note.service";
import { LocalFileSystemStorageService } from "./storage/local-file-system-storage.service";
import { MinioStorageService } from "./storage/minio-storage.service";
import { STORAGE_SERVICE, StorageService } from "./storage/storage.service";

/**
 * 笔记模块（对应 Java note-module）。导出 service/repository 供
 * social/recommend/feed 模块注入 NoteRepository 等。
 */
@Module({
  controllers: [NoteController, MediaController],
  providers: [
    NoteService,
    NoteRepository,
    NoteImageRepository,
    NoteTagRepository,
    KafkaPublisher,
    {
      // 敏感词匹配器：内置基础词表 + 环境变量追加表，装配期一次性构建 Trie。
      provide: SENSITIVE_WORD_MATCHER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new SensitiveWordMatcher([
          ...DEFAULT_SENSITIVE_WORDS,
          ...config.moderation.sensitiveWords,
        ]),
    },
    AiAuditService,
    {
      // AI 审核提供者：按配置选型，未知名称告警后回退内置确定性规则实现。
      provide: AI_AUDIT_PROVIDER,
      inject: [APP_CONFIG, SENSITIVE_WORD_MATCHER],
      useFactory: (config: AppConfig, scanner: SensitiveWordScanner) => {
        const name = config.moderation.aiAudit.provider;
        if (name !== "heuristic") {
          console.warn(
            `[config] unknown APP_AI_AUDIT_PROVIDER="${name}", falling back to heuristic`,
          );
        }
        return new HeuristicAiAuditProvider(scanner);
      },
    },
    {
      // 本地盘实现总是实例化：storage.type 非 minio 时它是默认媒体存储，也便于单独测试。
      provide: LocalFileSystemStorageService,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new LocalFileSystemStorageService(config.storage),
    },
    {
      // 按 storage.type 选型媒体存储实现；异步工厂保证 minio 分支在注入前完成建桶。
      provide: STORAGE_SERVICE,
      inject: [APP_CONFIG, LocalFileSystemStorageService],
      useFactory: async (
        config: AppConfig,
        local: LocalFileSystemStorageService,
      ): Promise<StorageService> => {
        if (config.storage.type === "minio") {
          const client = new Client({
            endPoint: config.storage.minio.endpoint,
            port: config.storage.minio.port,
            useSSL: config.storage.minio.useSsl,
            accessKey: config.storage.minio.accessKey,
            secretKey: config.storage.minio.secretKey,
          });
          const service = new MinioStorageService(config.storage, client);
          // bucket 初始化失败会拒绝装配，阻止应用启动
          await service.ensureBucket();
          return service;
        }
        return local;
      },
    },
  ],
  exports: [
    NoteService,
    NoteRepository,
    NoteImageRepository,
    NoteTagRepository,
    STORAGE_SERVICE,
    LocalFileSystemStorageService,
  ],
})
export class NoteModule {}
