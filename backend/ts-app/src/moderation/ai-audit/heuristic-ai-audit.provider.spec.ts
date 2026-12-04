import { describe, expect, it, vi } from "vitest";
import { SensitiveWordMatcher, DEFAULT_SENSITIVE_WORDS } from "../sensitive-word";
import { HeuristicAiAuditProvider } from "./heuristic-ai-audit.provider";

/**
 * 默认 AI 审核提供者的确定性打分测试：固定"无风险即 0 分"与"每类信号都有可解释标签"，
 * 防止规则改动悄悄改变自动分流的判断基础。
 */
describe("HeuristicAiAuditProvider", () => {
  const provider = new HeuristicAiAuditProvider(
    new SensitiveWordMatcher(DEFAULT_SENSITIVE_WORDS),
  );

  // 测试点：干净内容必须得到 0 分与空标签，不得产生任何风险噪声。
  // 预置：正常标题/正文/标签；步骤：review；预期：riskScore=0、decision=APPROVE、labels 为空。
  it("scoresCleanContentAsZeroRisk", async () => {
    const verdict = await provider.review({
      noteId: 1,
      title: "周末去山里看云海",
      content: "早上五点出发，山顶风很大，云海很值得。",
      tags: ["旅行", "photography"],
      imageCount: 3,
    });

    expect(verdict).not.toBeNull();
    expect(verdict?.riskScore).toBe(0);
    expect(verdict?.decision).toBe("APPROVE");
    expect(verdict?.labels).toEqual([]);
    expect(verdict?.provider).toBe("heuristic-v1");
  });

  // 测试点：敏感词命中必须给出 sensitive_word 标签并抬高风险分（封顶 0.7）。
  // 预置：正文含两个内置敏感词；步骤：review；
  // 预期：标签含 sensitive_word、分数约 0.7（两次命中触及封顶）。
  it("flagsSensitiveWordsAndCapsTheirContribution", async () => {
    const verdict = await provider.review({
      noteId: 2,
      title: "代开发票",
      content: "刷单返利，加微信详聊",
      tags: [],
      imageCount: 0,
    });

    expect(verdict?.labels).toContain("sensitive_word");
    expect(verdict?.labels).toContain("contact_info");
    expect(verdict?.riskScore).toBeGreaterThan(0.7);
    expect(verdict?.riskScore).toBeLessThanOrEqual(1);
    expect(verdict?.decision).toBe("REJECT");
  });

  // 测试点：外链与刷屏信号各自打标，并保证最终分数不超过 1。
  // 预置：正文含两个外链与长串重复字符；步骤：review；
  // 预期：标签含 external_link 与 spam_repetition，riskScore ≤ 1。
  it("labelsExternalLinksAndRepetitionWithinUnitInterval", async () => {
    const verdict = await provider.review({
      noteId: 3,
      title: "看这里",
      content:
        "http://a.example.com 和 https://b.example.com 啊啊啊啊啊啊啊啊啊啊",
      tags: [],
      imageCount: 1,
    });

    expect(verdict?.labels).toContain("external_link");
    expect(verdict?.labels).toContain("spam_repetition");
    expect(verdict?.riskScore).toBeLessThanOrEqual(1);
  });
});
