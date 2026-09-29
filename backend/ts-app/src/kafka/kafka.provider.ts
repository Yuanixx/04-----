/**
 * @file kafka.provider.ts
 * @brief kafkajs 客户端 Provider：按 AppConfig 构建 KafkaClient 并导出 KAFKA 令牌。
 * @description 单例客户端供 consumer bridge 与 publisher 共享；broker 地址与 groupId 来自 AppConfig.kafka。
 */
/**
 * Kafka 客户端 provider：基于配置创建全局共享的 kafkajs Kafka 实例。
 * producer/consumer 由各使用方（如 KafkaPublisher）在此实例上派生。
 */
import { FactoryProvider } from "@nestjs/common";
import { Kafka } from "kafkajs";
import { APP_CONFIG, AppConfig } from "../config/app-config";

/** NestJS 注入 token；注入得到 kafkajs 的 Kafka 客户端。 */
export const KAFKA = Symbol("KAFKA");
/** 客户端类型别名：业务模块依赖此抽象而非直接 import kafkajs。 */
export type KafkaClient = Kafka;

export const kafkaProvider: FactoryProvider = {
  provide: KAFKA,
  inject: [APP_CONFIG],
  useFactory: (config: AppConfig) =>
    // kafkajs 2.2.4 中 createPartitioner 仅存在于 ProducerConfig（src/producer/index.js 默认即
    // DefaultPartitioner/murmur2，与 Java kafkaTemplate.send 一致）；KafkaConfig 不接收该字段，
    // 因此在各 producer() 调用点显式传入 Partitioners.DefaultPartitioner，消除对默认行为的版本依赖。
    new Kafka({
      clientId: "recsys-ts-app",
      brokers: config.kafka.brokers,
    }),
};
