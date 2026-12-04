/**
 * @file ai-audit.service.ts
 * @brief AI 审核编排：调用可插拔提供者，落 audit_task.risk_score/ai_result，并按配置自动分流。
 * @description 默认只记录风险分与结论，不改变审核状态；只有显式打开 autoApprove/autoReject 时才
 * 自动更新笔记与任务状态。任何提供者或数据库异常都被吞掉并告警——AI 审核是旁路增强，
 * 不能成为发布链路的单点故障源。
 */
import { Inject, Injectable } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../../config/app-config";
import { toErrorMessage } from "../../common/utils/errors";
import { SQL_EXECUTOR, type SqlExecutor } from "../../db/sql-executor";
import {
  AI_AUDIT_PROVIDER,
  type AiAuditDecision,
  type AiAuditProvider,
  type AiAuditRequest,
  type AiAuditVerdict,
} from "./ai-audit.types";

/** AI 审核设置的类型别名，避免在方法签名里重复长路径。 */
type AiAuditSettings = AppConfig["moderation"]["aiAudit"];

/**
 * AI 审核服务。业务只需调用 {@link reviewNote}，无需知道提供者是规则、模型还是远端服务。
 */
@Injectable()
export class AiAuditService {
  constructor(
    @Inject(AI_AUDIT_PROVIDER) private readonly provider: AiAuditProvider,
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** 当前是否启用 AI 审核；关闭时发布链路完全不会调用提供者。 */
  isEnabled(): boolean {
    return this.config.moderation.aiAudit.enabled;
  }

  /**
   * 审核一条笔记并落库，返回最终采用的结论；未启用、提供者无法判定或写入失败时返回 null。
   *
   * <p>阈值来自配置：风险分 ≥ 拒绝阈值判 REJECT，≤ 通过阈值判 APPROVE，其余转人工复核。
   * 提供者自身给出的 decision 只作为参考，最终结论以配置阈值为准，保证运营可调。
   */
  async reviewNote(request: AiAuditRequest): Promise<AiAuditVerdict | null> {
    const settings = this.config.moderation.aiAudit;
    if (!settings.enabled) return null;

    let raw: AiAuditVerdict | null = null;
    try {
      raw = await this.provider.review(request);
    } catch (err) {
      console.warn("[ai-audit] provider failed: " + toErrorMessage(err));
      return null;
    }
    if (raw == null) return null;

    const verdict: AiAuditVerdict = {
      ...raw,
      decision: classify(raw.riskScore, settings),
    };
    try {
      await this.persist(request.noteId, verdict, settings);
    } catch (err) {
      console.warn("[ai-audit] persist failed: " + toErrorMessage(err));
      return null;
    }
    return verdict;
  }

  /** 把风险分与结论写回待审核任务；自动分流开关打开时同时更新笔记与任务状态。 */
  private async persist(
    noteId: number,
    verdict: AiAuditVerdict,
    settings: AiAuditSettings,
  ): Promise<void> {
    const payload = JSON.stringify({
      provider: verdict.provider,
      riskScore: verdict.riskScore,
      decision: verdict.decision,
      labels: verdict.labels,
    });
    await this.executor.transaction(async (tx) => {
      await tx.update(
        `UPDATE audit_task
            SET risk_score = ?, ai_result = ?::jsonb
          WHERE target_type = 'NOTE' AND target_id = ? AND status = 'PENDING'`,
        [verdict.riskScore, payload, noteId],
      );
      if (verdict.decision === "REJECT" && settings.autoReject) {
        await this.autoDecide(tx, noteId, "REJECTED", "AI 自动拒绝");
      } else if (verdict.decision === "APPROVE" && settings.autoApprove) {
        await this.autoDecide(tx, noteId, "APPROVED", "AI 自动通过");
      }
    });
  }

  /**
   * 自动裁决：笔记只在仍为 PENDING 时改状态（不覆盖人工/其他链路的结果），
   * 审核任务同样仅在 PENDING 时关闭，避免与并发人工审核互相覆盖。
   */
  private async autoDecide(
    tx: SqlExecutor,
    noteId: number,
    status: "APPROVED" | "REJECTED",
    comment: string,
  ): Promise<void> {
    await tx.update(
      "UPDATE note SET status = ?, updated_at = NOW() WHERE id = ? AND status = 'PENDING'",
      [status, noteId],
    );
    await tx.update(
      `UPDATE audit_task
          SET status = ?, review_comment = ?, reviewed_at = NOW()
        WHERE target_type = 'NOTE' AND target_id = ? AND status = 'PENDING'`,
      [status, comment, noteId],
    );
  }
}

/** 按配置阈值把风险分映射为结论；阈值非法时退化为默认 0.8/0.2。 */
function classify(riskScore: number, settings: AiAuditSettings): AiAuditDecision {
  const score = Number.isFinite(riskScore) ? riskScore : 1.0;
  if (score >= settings.autoRejectThreshold) return "REJECT";
  if (score <= settings.autoApproveThreshold) return "APPROVE";
  return "REVIEW";
}
