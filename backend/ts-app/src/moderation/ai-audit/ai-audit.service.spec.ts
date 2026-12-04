import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config/app-config";
import type { SqlExecutor } from "../../db/sql-executor";
import type { AiAuditProvider, AiAuditRequest } from "./ai-audit.types";
import { AiAuditService } from "./ai-audit.service";

/**
 * AI 审核编排测试：锁定"关闭即不调用"、"只记录不裁决"与"自动分流只在显式开启时生效"，
 * 并确认提供者异常不会影响发布链路。
 */
describe("AiAuditService", () => {
  const request: AiAuditRequest = {
    noteId: 11,
    title: "标题",
    content: "正文",
    tags: ["t"],
    imageCount: 1,
  };

  /** 构造配置/提供者/执行器替身；settings 覆盖默认的关闭状态。 */
  function createService(options: {
    enabled?: boolean;
    autoReject?: boolean;
    autoApprove?: boolean;
    riskScore?: number;
    providerError?: Error;
  }) {
    const config = {
      moderation: {
        sensitiveWords: [],
        aiAudit: {
          enabled: options.enabled ?? true,
          provider: "heuristic",
          autoRejectThreshold: 0.8,
          autoApproveThreshold: 0.2,
          autoReject: options.autoReject ?? false,
          autoApprove: options.autoApprove ?? false,
        },
      },
    } as unknown as AppConfig;
    const review = vi.fn(async () => {
      if (options.providerError != null) throw options.providerError;
      return {
        provider: "stub",
        riskScore: options.riskScore ?? 0.1,
        decision: "APPROVE" as const,
        labels: ["stub"],
      };
    });
    const provider = { name: () => "stub", review } as unknown as AiAuditProvider;
    const update = vi.fn(async (_sqlText: string, _params?: unknown[]) => 1);
    const executor = {
      update,
      transaction: vi.fn(async (fn: (tx: SqlExecutor) => Promise<unknown>) =>
        fn({ update } as unknown as SqlExecutor),
      ),
    } as unknown as SqlExecutor;
    return {
      service: new AiAuditService(provider, executor, config),
      update,
      review,
    };
  }

  // 测试点：未启用 AI 审核时不得调用提供者、不得写库。
  // 预置：enabled=false；步骤：reviewNote；预期：返回 null 且 review 未调用。
  it("doesNothingWhenAiAuditIsDisabled", async () => {
    const { service, review, update } = createService({ enabled: false });

    await expect(service.reviewNote(request)).resolves.toBeNull();
    expect(review).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  // 测试点：启用但未开自动分流时，只写 risk_score/ai_result，不改笔记与任务状态。
  // 预置：riskScore=0.1、autoApprove=false；步骤：reviewNote；
  // 预期：命中 APPROVE、唯一一次 UPDATE 是 audit_task 的风险分写入。
  it("recordsRiskScoreWithoutAutoDecidingByDefault", async () => {
    const { service, update } = createService({ riskScore: 0.1 });

    const verdict = await service.reviewNote(request);

    expect(verdict?.decision).toBe("APPROVE");
    expect(update).toHaveBeenCalledTimes(1);
    expect(String(update.mock.calls[0]?.[0])).toContain("UPDATE audit_task");
    expect(update.mock.calls[0]?.[1]).toEqual([
      0.1,
      JSON.stringify({
        provider: "stub",
        riskScore: 0.1,
        decision: "APPROVE",
        labels: ["stub"],
      }),
      11,
    ]);
  });

  // 测试点：开启 autoReject 且风险分越过阈值时必须自动拒绝笔记并关闭任务。
  // 预置：riskScore=0.95、autoReject=true；步骤：reviewNote；
  // 预期：共 3 次 UPDATE（风险分、笔记状态、任务状态），其中笔记更新为 REJECTED。
  it("autoRejectsHighRiskContentWhenEnabled", async () => {
    const { service, update } = createService({
      riskScore: 0.95,
      autoReject: true,
    });

    const verdict = await service.reviewNote(request);

    expect(verdict?.decision).toBe("REJECT");
    expect(update).toHaveBeenCalledTimes(3);
    const noteUpdate = update.mock.calls.find((call) =>
      String(call[0]).includes("UPDATE note SET status"),
    );
    expect(noteUpdate?.[1]?.[0]).toBe("REJECTED");
  });

  // 测试点：中间风险分必须转人工复核，不能触发任何自动裁决。
  // 预置：riskScore=0.5、autoReject/autoApprove 均开启；
  // 步骤：reviewNote；预期：decision=REVIEW 且只有风险分写入。
  it("routesMidRiskToManualReview", async () => {
    const { service, update } = createService({
      riskScore: 0.5,
      autoReject: true,
      autoApprove: true,
    });

    const verdict = await service.reviewNote(request);

    expect(verdict?.decision).toBe("REVIEW");
    expect(update).toHaveBeenCalledTimes(1);
  });

  // 测试点：提供者异常必须被吞掉并返回 null，不能让发布链路失败。
  // 预置：provider 抛错；步骤：reviewNote；预期：resolve 为 null 且不写库。
  it("swallowsProviderFailures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service, update } = createService({
      providerError: new Error("model offline"),
    });

    await expect(service.reviewNote(request)).resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("[ai-audit]");
    warnSpy.mockRestore();
  });
});
