/**
 * @file recall-config.ts
 * @brief 召回静态配置：七通道的启用开关、候选上限、超时与权重。
 * @description 从 AppConfig.recall.channels 读取默认值；isEnabled/getMaxCandidates/getTimeoutMs/getWeight 构成编排器的静态参数面，运行时可被 RecommendationConfigService 覆盖。
 */
import { Inject, Injectable } from "@nestjs/common";
import {
  APP_CONFIG,
  type AppConfig,
  type RecallChannelId,
} from "../../config/app-config";

/** {@code recall.channels} 配置绑定。只有显式出现在 map 且 enabled=true 的通道会执行。 */
@Injectable()
export class RecallConfig {
  constructor(@Inject(APP_CONFIG) private readonly appConfig: AppConfig) {}

  /** 仅当通道在配置 Map 中显式存在且 enabled=true 时返回 true。 */
  isEnabled(channelId: string): boolean {
    const channel =
      this.appConfig.recall.channels[channelId as RecallChannelId];
    return channel != null && channel.enabled;
  }

  /** 返回单路等待上限（毫秒）；缺失配置使用 200ms 默认值但不会因此启用通道。 */
  getTimeoutMs(channelId: string): number {
    return (
      this.appConfig.recall.channels[channelId as RecallChannelId]?.timeoutMs ??
      200
    );
  }

  /** 返回送入该召回路的候选上限；缺失条目回退 100。 */
  getMaxCandidates(channelId: string): number {
    return (
      this.appConfig.recall.channels[channelId as RecallChannelId]
        ?.maxCandidates ?? 100
    );
  }

  /** 返回路内分数归一化后使用的静态权重；缺失条目回退 1.0。 */
  getWeight(channelId: string): number {
    return (
      this.appConfig.recall.channels[channelId as RecallChannelId]?.weight ??
      1.0
    );
  }
}
