/**
 * @file ai-audit.types.ts
 * @brief AI 内容审核的可插拔契约：请求、结论与提供者接口。
 * @description 发布链路只依赖本文件定义的接口，具体实现（当前为确定性启发式，未来可换远端模型）
 * 通过 {@link AI_AUDIT_PROVIDER} 令牌注入，替换实现不需要改业务代码。
 */

/** 一次审核请求：只包含判定需要的字段，不携带作者身份等无关信息。 */
export interface AiAuditRequest {
  noteId: number;
  title: string;
  content: string;
  tags: readonly string[];
  imageCount: number;
}

/** 审核结论：通过 / 转人工复核 / 拒绝。 */
export type AiAuditDecision = "APPROVE" | "REVIEW" | "REJECT";

/** 提供者返回的判定结果；riskScore 为 [0,1] 的违规风险分。 */
export interface AiAuditVerdict {
  /** 提供者标识，写入 ai_result.provider，便于回溯是哪套规则/模型给出的结论。 */
  provider: string;
  /** 违规风险分，0 表示未发现风险，1 表示确定违规。 */
  riskScore: number;
  decision: AiAuditDecision;
  /** 命中的风险标签，便于运营快速理解原因。 */
  labels: string[];
}

/** AI 审核提供者契约。 */
export interface AiAuditProvider {
  /** 提供者名称，写入结论的 provider 字段。 */
  name(): string;

  /**
   * 执行审核。返回 null 表示本次无法判定（例如远端模型不可用），
   * 调用方据此保持审核任务原状，绝不把"无法判定"当成"通过"。
   */
  review(request: AiAuditRequest): Promise<AiAuditVerdict | null>;
}

/** Nest 注入令牌：业务只依赖该令牌，实现可替换。 */
export const AI_AUDIT_PROVIDER = Symbol("AI_AUDIT_PROVIDER");
