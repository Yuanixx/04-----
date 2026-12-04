/**
 * @file search-index-initializer.ts
 * @brief 启动期索引初始化：ES 启用时按显式 mapping 幂等创建 notes 索引。
 * @description 初始化失败只告警不阻断启动：搜索读路径仍可服务（无索引时返回零命中），
 * 写入路径的失败由索引消费边界进 DLQ，避免 ES 抖动把整个 API 拖死。
 */
import { Inject, Injectable, OnModuleInit } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import {
  ELASTICSEARCH_CLIENT,
  ElasticsearchClient,
} from "./elasticsearch-client";
import { ensureNoteIndex } from "./note-index";

/** ES 启用时的索引引导器；ES 关闭（client 为 null）时不做任何操作。 */
@Injectable()
export class SearchIndexInitializer implements OnModuleInit {
  constructor(
    @Inject(ELASTICSEARCH_CLIENT)
    private readonly client: ElasticsearchClient | null,
  ) {}

  /** 幂等创建 notes 索引；失败记录 [ALERT] 并继续启动。 */
  async onModuleInit(): Promise<void> {
    if (this.client == null) return;
    try {
      await ensureNoteIndex(this.client);
    } catch (error) {
      console.warn(
        `[ALERT] notes index bootstrap failed, search will run without explicit mapping: ${toErrorMessage(error)}`,
      );
    }
  }
}
