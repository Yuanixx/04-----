/**
 * @file retrieval-spaces.service.ts
 * @brief 召回空间选择服务：运行时配置 `recall.vectorSpaceId` + 空间目录校验。
 * @description 运营侧可以在 Redis `rec:config` 的 recall section 里切换向量召回读取的空间（默认双塔）。未知 id 回退默认空间并告警，绝不让脏配置把召回变成静默 0 候选；切换空间不需要重启，但要求目标空间已经由离线脚本落库。
 */
import { Injectable } from "@nestjs/common";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import {
  describeSpace,
  findRetrievalSpace,
  type RetrievalSpace,
  TWO_TOWER_SPACE,
} from "./retrieval-space";

/** 运行时配置里的空间开关键名，放在 recall section 内便于运营后台一处维护。 */
export const VECTOR_SPACE_CONFIG_KEY = "vectorSpaceId";

/**
 * 解析向量召回当前使用的空间。
 *
 * <p>只做“读配置 + 白名单校验”，不检查该空间在库里是否真的有数据：
 * 空空间自然地让上游走向种子近邻与热门/新鲜度降级，无需在此制造第二套判断。
 */
@Injectable()
export class RetrievalSpacesService {
  constructor(private readonly runtimeConfig: RecommendationConfigService) {}

  /** 返回向量召回空间；配置缺失或非法时返回双塔空间。 */
  async vectorSpace(): Promise<RetrievalSpace> {
    const configured = await this.runtimeConfig.getString(
      "recall",
      VECTOR_SPACE_CONFIG_KEY,
      TWO_TOWER_SPACE.id,
    );
    const space = findRetrievalSpace(configured);
    if (space != null) return space;
    console.warn(
      `[recall] unknown ${VECTOR_SPACE_CONFIG_KEY}=${configured}, ` +
        `falling back to ${describeSpace(TWO_TOWER_SPACE)}`,
    );
    return TWO_TOWER_SPACE;
  }
}
