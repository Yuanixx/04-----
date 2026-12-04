/**
 * @file recommend.module.ts
 * @brief recommend 模块装配：召回/排序/重排/特征/向量近邻的注册与导出。
 * @description providers 含编排器、八通道、AnnRepository/RetrievalSpacesService、RankingService/RerankService/FeatureExtractor 与配置服务；exports 暴露 Feed 所需协作服务。向量表只由离线导出脚本写入，在线链路只读。
 */
import { Module } from "@nestjs/common";
import { RecommendationConfigService } from "./config/recommendation-config.service";
import { RecallConfig } from "./recall/recall-config";
import { RECALL_CHANNELS } from "./recall/recall-orchestrator";
import { RecallOrchestrator } from "./recall/recall-orchestrator";
import { HotRecall } from "./recall/hot-recall";
import { VectorRecall } from "./recall/vector-recall";
import { FollowRecall } from "./recall/follow-recall";
import { ItemCFRecall } from "./recall/item-cf-recall";
import { TagRecall } from "./recall/tag-recall";
import { SemanticRecall } from "./recall/semantic-recall";
import { ExploreRecall } from "./recall/explore-recall";
import { NewNoteRecall } from "./recall/new-note-recall";
import { FeatureExtractor } from "./feature/feature-extractor";
import { RankingService } from "./ranking/ranking.service";
import { RerankService } from "./rerank/rerank.service";
import { SeenFilterService } from "./seen/seen-filter.service";
import { ExperimentAssignmentService } from "./experiment/experiment-assignment.service";
import { ExposureLoggerService } from "./exposure/exposure-logger.service";
import { AnnRepository } from "./retrieval/ann-repository";
import { RetrievalSpacesService } from "./retrieval/retrieval-spaces.service";
import { RecommendationPolicyService } from "./policy/recommendation-policy.service";
import { NoteRepository } from "./repository/note.repository";
import { NoteTagRepository } from "./repository/note-tag.repository";
import { NoteImageRepository } from "./repository/note-image.repository";

/**
 * 推荐模块（对应 Java recommend-module）。编排、排序、重排与向量近邻的 provider 全部注册于此，
 * 由收尾阶段在 app.module 装配；召回通道以固定顺序经 RECALL_CHANNELS token 多值注入。
 */
@Module({
  providers: [
    // 配置层：运行时参数读取 + 召回静态配额/开关。
    RecommendationConfigService,
    RecallConfig,
    // 八路召回通道：热门/向量/语义/关注/ItemCF/标签/探索/新笔记。
    HotRecall,
    VectorRecall,
    SemanticRecall,
    FollowRecall,
    ItemCFRecall,
    TagRecall,
    ExploreRecall,
    NewNoteRecall,
    // 编排器：并发调度八路、路内归一化加权、去重与稳定排序。
    RecallOrchestrator,
    // 向量检索层：空间目录 + pgvector 近邻查询（在线只读，写入方是离线导出脚本）。
    AnnRepository,
    RetrievalSpacesService,
    // 策略号：召回空间 + 排序契约，写入会话快照与曝光事实。
    RecommendationPolicyService,
    // 仓储层：笔记/标签/图片三类数据访问。
    NoteRepository,
    NoteTagRepository,
    NoteImageRepository,
    // 特征与排序链路：特征抽取 → 精排 → 重排。
    FeatureExtractor,
    RankingService,
    RerankService,
    // 已看过滤：布隆过滤器优先，RedisBloom 缺失时回退精确 Set。
    SeenFilterService,
    // 实验分桶与曝光落库：分桶驱动排序权重覆盖，曝光行带 experiment/bucket。
    ExperimentAssignmentService,
    ExposureLoggerService,
    {
      // 多值注入 token 工厂：按固定顺序组装八路通道，该顺序即编排层的默认遍历顺序。
      provide: RECALL_CHANNELS,
      useFactory: (
        hot: HotRecall,
        vector: VectorRecall,
        semantic: SemanticRecall,
        follow: FollowRecall,
        itemcf: ItemCFRecall,
        tag: TagRecall,
        explore: ExploreRecall,
        newNote: NewNoteRecall,
      ) => [hot, vector, semantic, follow, itemcf, tag, explore, newNote],
      inject: [
        HotRecall,
        VectorRecall,
        SemanticRecall,
        FollowRecall,
        ItemCFRecall,
        TagRecall,
        ExploreRecall,
        NewNoteRecall,
      ],
    },
  ],
  // 仅暴露七个门面（编排/排序/重排/配置/已看过滤/曝光/策略号），通道与近邻细节不外泄。
  exports: [
    RecallOrchestrator,
    RankingService,
    RerankService,
    RecommendationConfigService,
    SeenFilterService,
    ExposureLoggerService,
    RecommendationPolicyService,
  ],
})
export class RecommendModule {}
