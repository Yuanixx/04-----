/**
 * @file behavior.module.ts
 * @brief behavior 模块装配：注册消费者桥接器、投影器与向量索引服务。
 * @description 导入 InfraModule 获取中间件令牌；providers 含 BehaviorConsumerBridge/BehaviorEventConsumer/BehaviorStateProjector/VectorIndexService/DLQ sender，exports 暴露投影器与向量服务供 recommend/search 模块复用。
 */
import { Module } from "@nestjs/common";
import { NoteModule } from "../note/note.module";
import { RecommendModule } from "../recommend/recommend.module";
import { BehaviorConsumerBridge } from "./behavior-consumer-bridge";
import { behaviorDlqSenderProvider } from "./behavior-dlq-sender";
import { BehaviorEventConsumer } from "./behavior-event-consumer";

/**
 * 行为事件消费模块（对应 Java app 模块 kafka 包）：消费者 + DLQ 发送 provider。
 * 依赖 RecommendModule exports 的 VectorIndexService 与 NoteModule exports 的
 * NoteTagRepository；REDIS / SQL_EXECUTOR / KAFKA 由全局 InfraModule 提供。
 */
@Module({
  imports: [RecommendModule, NoteModule],
  providers: [
    behaviorDlqSenderProvider,
    BehaviorEventConsumer,
    BehaviorConsumerBridge,
  ],
  exports: [BehaviorEventConsumer],
})
export class BehaviorModule {}
