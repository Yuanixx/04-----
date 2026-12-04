/**
 * @file behavior.module.ts
 * @brief behavior 模块装配：注册消费者桥接器与投影器。
 * @description 导入 InfraModule 获取中间件令牌；providers 含 BehaviorConsumerBridge/BehaviorEventConsumer/DLQ sender，exports 暴露消费者供 bootstrap 装配。
 */
import { Module } from "@nestjs/common";
import { NoteModule } from "../note/note.module";
import { BehaviorConsumerBridge } from "./behavior-consumer-bridge";
import { behaviorDlqSenderProvider } from "./behavior-dlq-sender";
import { BehaviorEventConsumer } from "./behavior-event-consumer";
import { BehaviorController } from "./behavior.controller";
import { BehaviorReportService } from "./behavior-report.service";

/**
 * 行为事件模块（对应 Java app 模块 kafka 包）：Kafka 消费者 + DLQ + 客户端行为上报。
 * 依赖 NoteModule exports 的 NoteTagRepository；REDIS / SQL_EXECUTOR / KAFKA 由全局 InfraModule 提供。
 */
@Module({
  imports: [NoteModule],
  controllers: [BehaviorController],
  providers: [
    behaviorDlqSenderProvider,
    BehaviorEventConsumer,
    BehaviorConsumerBridge,
    BehaviorReportService,
  ],
  exports: [BehaviorEventConsumer],
})
export class BehaviorModule {}
