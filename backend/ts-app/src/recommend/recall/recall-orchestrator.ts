/**
 * @file recall-orchestrator.ts
 * @brief 七路召回编排器：并发执行、路内归一化、跨通道去重与确定性排序。
 * @description 关键不变量：①各路先 min-max 归一化再乘运行时权重，跨通道分数才可比；②重复 noteId 保留高分组，等分按 noteId/channelId 固定次序决胜——完成顺序互换结果不变；③单通道同步抛错只记零候选不中止整体（故障隔离）。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import type { RecallChannel, RecallResult } from "./recall-channel";
import { withTimeout } from "./recall-channel";
import { RecallConfig } from "./recall-config";

/** NestJS 多值注入 token：模块中按固定顺序提供全部召回通道（对应 Java 注入 List<RecallChannel>）。 */
export const RECALL_CHANNELS = Symbol("RECALL_CHANNELS");

/** 编排后的候选视图，分数已完成路内归一化和通道加权；来源是去重决胜后保留的通道。 */
export interface CandidateResult {
  noteId: number | null;
  score: number;
  sourceChannel: string;
  /** 作者是否在关注列表内；跨通道去重时按「或」合并，只要 follow 通道命中过就是 true。 */
  inNetwork?: boolean;
}

/**
 * 一次七路编排的聚合结果，保存确定性排序后的候选与每路成功产出数。
 * 计数包含去重前的截断结果，便于观测通道健康；{@link results} 提供排序层使用的扁平视图。
 */
export class CandidateSet {
  constructor(
    public readonly items: RecallResult[],
    public readonly channelCounts: Map<string, number>,
  ) {}

  /** 将内部召回结果无损映射为排序输入，保持 items 的稳定顺序。 */
  results(): CandidateResult[] {
    return this.items.map((r) => ({
      noteId: r.noteId,
      score: r.score,
      sourceChannel: r.channelId,
      inNetwork: r.inNetwork === true,
    }));
  }
}

/** 稳定决胜次序：分数降序 → noteId 升序 → channelId 升序（null 最后）。 */
function compareCandidates(a: RecallResult, b: RecallResult): number {
  if (b.score !== a.score) return b.score - a.score;
  const na = a.noteId ?? Number.MIN_SAFE_INTEGER;
  const nb = b.noteId ?? Number.MIN_SAFE_INTEGER;
  if (na !== nb) return na - nb;
  const ca = a.channelId ?? "";
  const cb = b.channelId ?? "";
  if (ca === cb) return 0;
  if (ca === "") return 1;
  if (cb === "") return -1;
  return ca < cb ? -1 : 1;
}

/**
 * 并发执行已启用通道并合并结果。每路有限分数先做 min-max 归一化再乘权重；同一路所有分数
 * 相等时，正值归一为 1、非正值归一为 0。跨路重复 noteId 优先保留高分结果；分数相同时按
 * noteId、channelId 固定次序决胜，避免异步完成时序改变结果。最终最多返回 3000 条。
 * 超时、异常或同步拒绝的通道贡献零候选，不会使整个召回失败。
 */
@Injectable()
export class RecallOrchestrator {
  private static readonly RESULT_LIMIT = 3000;

  constructor(
    @Inject(RECALL_CHANNELS) private readonly channels: RecallChannel[],
    private readonly config: RecallConfig,
    private readonly runtimeConfig: RecommendationConfigService,
  ) {}

  /** 并发执行已启用通道，分别施加通道超时并隔离异常；完成后去重并按固定次序稳定排序。 */
  async execute(
    userId: number | null,
    sessionId: string,
  ): Promise<CandidateSet> {
    const enabled = this.channels.filter((ch) =>
      this.config.isEnabled(ch.channelId()),
    );

    const channelCounts = new Map<string, number>();
    const all: RecallResult[] = [];

    await Promise.all(
      enabled.map(async (ch) => {
        const channelMax = this.config.getMaxCandidates(ch.channelId());
        const channelWeight = await this.runtimeConfig.getDouble(
          "recall",
          this.weightKey(ch.channelId()),
          this.config.getWeight(ch.channelId()),
        );
        const ctx = { userId, sessionId, maxCandidates: channelMax };
        try {
          const results = await withTimeout(
            ch.recall(ctx),
            this.config.getTimeoutMs(ch.channelId()),
          );
          const weighted = this.normalizeAndWeight(
            ch.channelId(),
            results,
            channelWeight,
            channelMax,
          );
          channelCounts.set(ch.channelId(), weighted.length);
          all.push(...weighted);
        } catch (err) {
          channelCounts.set(ch.channelId(), 0);
          console.warn(
            `[recall] channel ${ch.channelId()} failed, contributing 0 candidates: ${toErrorMessage(err)}`,
          );
        }
      }),
    );

    const deduped = new Map<number, RecallResult>();
    for (const r of all) {
      const noteId = r.noteId;
      if (noteId == null) continue;
      const existing = deduped.get(noteId);
      if (existing == null) {
        deduped.set(noteId, r);
      } else if (compareCandidates(r, existing) < 0) {
        // 换胜者时保留 in-network 标记：follow 通道分数可能较低，但关注事实不能丢。
        deduped.set(
          noteId,
          existing.inNetwork === true ? { ...r, inNetwork: true } : r,
        );
      } else if (r.inNetwork === true) {
        existing.inNetwork = true;
      }
    }

    const sorted = [...deduped.values()]
      .sort(compareCandidates)
      .slice(0, RecallOrchestrator.RESULT_LIMIT);

    return new CandidateSet(sorted, channelCounts);
  }

  private normalizeAndWeight(
    channelId: string,
    results: RecallResult[] | null | undefined,
    weight: number,
    maxCandidates: number,
  ): RecallResult[] {
    if (results == null || results.length === 0 || weight <= 0) {
      return [];
    }
    const valid = results
      .filter((r) => r != null && r.noteId != null && Number.isFinite(r.score))
      .slice(0, Math.max(0, maxCandidates));
    if (valid.length === 0) {
      return [];
    }

    let min = Infinity;
    let max = -Infinity;
    for (const r of valid) {
      if (r.score < min) min = r.score;
      if (r.score > max) max = r.score;
    }
    const range = max - min;
    return valid.map((result) => {
      const normalized =
        range > 1e-12 ? (result.score - min) / range : max > 0 ? 1.0 : 0.0;
      return {
        noteId: result.noteId,
        channelId,
        score: normalized * weight,
        ...(result.inNetwork === true ? { inNetwork: true } : {}),
      };
    });
  }

  private weightKey(channelId: string): string {
    switch (channelId) {
      case "new_note":
        return "newNoteWeight";
      case "itemcf":
        return "itemCfWeight";
      default:
        return channelId + "Weight";
    }
  }
}
