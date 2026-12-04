/**
 * @file heuristic-ai-audit.provider.ts
 * @brief 默认 AI 审核实现：确定性规则打分，不依赖外部模型服务。
 * @description 该实现只使用仓库内可解释信号（敏感词命中、外链、联系方式、刷屏重复、全大写），
 * 因此可在离线和无网络环境复现；它不是训练模型，输出的风险分只用于排序人工审核优先级。
 */
import type { SensitiveWordScanner } from "../sensitive-word";
import type {
  AiAuditDecision,
  AiAuditProvider,
  AiAuditRequest,
  AiAuditVerdict,
} from "./ai-audit.types";

/** 单条规则对风险分的最大贡献，避免单一信号直接把内容判死。 */
const SENSITIVE_HIT_WEIGHT = 0.35;
const SENSITIVE_TOTAL_CAP = 0.7;
const EXTERNAL_LINK_WEIGHT = 0.1;
const EXTERNAL_LINK_CAP = 0.2;
const CONTACT_WEIGHT = 0.2;
const REPETITION_WEIGHT = 0.1;
const SHOUTING_WEIGHT = 0.1;

/** 联系方式特征：连续 8 位以上数字、常见即时通讯关键词。 */
const CONTACT_PATTERNS = [
  /(?:\d[\s-]?){8,}/u,
  /(?:加|联系|私聊)\s*(?:我|v|V|微|信|qq|QQ)/u,
  /微信|weixin|wechat|telegram|whatsapp/iu,
];

/** 外链特征：http(s) 或裸域名。 */
const LINK_PATTERN = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/iu;

/** 刷屏特征：同一字符连续出现 8 次以上。 */
const REPETITION_PATTERN = /(.)\1{7,}/u;

/**
 * 确定性启发式 AI 审核提供者。
 *
 * <p>打分规则可解释、可复现：敏感词按命中次数累加并封顶，外链按条数累加并封顶，
 * 联系方式/刷屏/全大写各自固定加分，最后裁剪到 [0,1]。
 */
export class HeuristicAiAuditProvider implements AiAuditProvider {
  constructor(
    private readonly scanner: SensitiveWordScanner,
    private readonly nameValue: string = "heuristic-v1",
  ) {}

  name(): string {
    return this.nameValue;
  }

  async review(request: AiAuditRequest): Promise<AiAuditVerdict | null> {
    const text = [request.title, request.content, ...request.tags].join("\n");
    const labels: string[] = [];
    let score = 0.0;

    const hits = this.scanner.scan(request.title, request.content, ...request.tags);
    if (hits.length > 0) {
      labels.push("sensitive_word");
      score += Math.min(SENSITIVE_TOTAL_CAP, hits.length * SENSITIVE_HIT_WEIGHT);
    }

    const linkCount = countMatches(text, LINK_PATTERN);
    if (linkCount > 0) {
      labels.push("external_link");
      score += Math.min(EXTERNAL_LINK_CAP, linkCount * EXTERNAL_LINK_WEIGHT);
    }

    if (CONTACT_PATTERNS.some((pattern) => pattern.test(text))) {
      labels.push("contact_info");
      score += CONTACT_WEIGHT;
    }

    if (REPETITION_PATTERN.test(text)) {
      labels.push("spam_repetition");
      score += REPETITION_WEIGHT;
    }

    if (isShouting(request.title)) {
      labels.push("shouting");
      score += SHOUTING_WEIGHT;
    }

    const riskScore = Math.min(1.0, Math.max(0.0, score));
    return {
      provider: this.nameValue,
      riskScore,
      decision: decide(riskScore),
      labels,
    };
  }
}

/** 风险分到结论的默认映射；阈值由 AiAuditService 按配置复核后可能覆盖。 */
function decide(riskScore: number): AiAuditDecision {
  if (riskScore >= 0.8) return "REJECT";
  if (riskScore >= 0.45) return "REVIEW";
  return "APPROVE";
}

/** 统计正则在文本中出现的次数（全局匹配，最多统计 10 次避免长文本拖慢）。 */
function countMatches(text: string, pattern: RegExp): number {
  const globalPattern = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g",
  );
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = globalPattern.exec(text)) !== null && count < 10) {
    count++;
    // 零宽匹配时手动推进，避免死循环。
    if (match.index === globalPattern.lastIndex) globalPattern.lastIndex++;
  }
  return count;
}

/** 标题全大写（且含字母、长度足够）视为标题党特征。 */
function isShouting(title: string): boolean {
  const letters = title.replace(/[^\p{L}]/gu, "");
  if (letters.length < 10) return false;
  const upper = letters.replace(/[^\p{Lu}]/gu, "");
  return upper.length / letters.length > 0.6;
}
