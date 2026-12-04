/**
 * @file recommendation-policy.service.ts
 * @brief 推荐策略号：把「召回空间 + 排序契约」压成一个可追溯标识，供会话快照与曝光事实打标。
 * @description 曝光行必须能回答「这一页由哪套策略产生」。策略号由服务端在快照构建时解析并写入
 * 会话 hash，客户端无法自报；离线归因、A/B 与反事实评估按 policy_version 分组即可复现候选集
 * 与排序口径。解析链：向量空间取 recall.vectorSpaceId 解析后的真实空间（配置非法回退双塔），
 * 排序后缀取 ranking.policyVersion（运营可覆盖，格式非法回退契约默认值）。
 */
import { Injectable } from "@nestjs/common";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import {
  COARSE_CONTRACT_VERSION,
  FINE_CONTRACT_VERSION,
} from "../feature/feature-definition";
import { describeSpace } from "../retrieval/retrieval-space";
import { RetrievalSpacesService } from "../retrieval/retrieval-spaces.service";

/** 策略号所在的运行时配置 section 与字段：跟随排序配置一起由管理端下发。 */
const POLICY_SECTION = "ranking";
const POLICY_VERSION_KEY = "policyVersion";

/** 粗排 + 精排契约默认后缀；调整契约版本时这里随之变化，旧曝光行的策略号保持不变。 */
export const DEFAULT_RANKING_POLICY_VERSION =
  COARSE_CONTRACT_VERSION + "+" + FINE_CONTRACT_VERSION;

/** 策略号上限，与 `feed_exposure.policy_version VARCHAR(64)` 严格对齐。 */
export const MAX_POLICY_VERSION_LENGTH = 64;

/** 策略号两段之间的分隔符：`<空间 model@version>|<排序策略>`。 */
export const POLICY_VERSION_SEPARATOR = "|";

/**
 * 排序策略后缀字符集：只允许字母数字与 `_ . : @ + -`，且不超过 32 字符。
 * 拒绝空白与 `|`，保证策略号可以按分隔符稳定拆成「空间 / 排序」两段。
 */
const RANKING_POLICY_PATTERN = /^[A-Za-z0-9_.:@+-]{1,32}$/;

/** 拼装策略号；纯函数，便于验收脚本与单测复用同一格式。 */
export function composePolicyVersion(
  spaceIdentity: string,
  rankingPolicy: string,
): string {
  return spaceIdentity + POLICY_VERSION_SEPARATOR + rankingPolicy;
}

/**
 * 策略号解析器。所有读取路径都有安全回退：配置缺失、格式非法或 Redis 故障时返回
 * 「双塔空间 + 契约默认排序」，保证策略号永远非空且长度可写入曝光表。
 */
@Injectable()
export class RecommendationPolicyService {
  constructor(
    private readonly runtimeConfig: RecommendationConfigService,
    private readonly retrievalSpaces: RetrievalSpacesService,
  ) {}

  /**
   * 解析当前生效的策略号，格式为 `<model@version>|<排序策略>`（如
   * `two-tower-v1@1|coarse-v1+fine-v2`）。
   *
   * <p>该方法在快照构建时调用一次，结果写入会话 hash 与曝光行；同一会话的多页共享
   * 同一策略号，除非刷新触发了快照重建。
   */
  async current(): Promise<string> {
    const space = await this.retrievalSpaces.vectorSpace();
    const rankingPolicy = await this.rankingPolicyVersion();
    return composePolicyVersion(describeSpace(space), rankingPolicy);
  }

  /**
   * 读取排序策略后缀。运营可以在 `rec:config` 的 ranking section 覆盖
   * `policyVersion`（例如接入新模型时写 `coarse-v1+fine-v3`），格式非法时回退默认值
   * 并告警——脏配置不能把策略号写成空串或超长串导致曝光写入失败。
   */
  private async rankingPolicyVersion(): Promise<string> {
    const configured = await this.runtimeConfig.getString(
      POLICY_SECTION,
      POLICY_VERSION_KEY,
      DEFAULT_RANKING_POLICY_VERSION,
    );
    if (!RANKING_POLICY_PATTERN.test(configured)) {
      console.warn(
        "[policy] invalid " +
          POLICY_SECTION +
          "." +
          POLICY_VERSION_KEY +
          "=" +
          configured +
          ", falling back to " +
          DEFAULT_RANKING_POLICY_VERSION,
      );
      return DEFAULT_RANKING_POLICY_VERSION;
    }
    return configured;
  }
}
