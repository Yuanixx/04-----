import { describe, expect, it } from "vitest";
import {
  DEFAULT_SENSITIVE_WORDS,
  SensitiveWordMatcher,
} from "./sensitive-word";

/**
 * 敏感词匹配器测试：命中定位、大小写与分隔符绕过、最长匹配优先、脱敏与词表清洗。
 * 全部为纯函数断言，不涉及数据库或网络。
 */
describe("SensitiveWordMatcher", () => {
  // 测试点：中文词按原样命中并给出正确下标。
  it("locatesChineseHitsWithIndex", () => {
    const matcher = new SensitiveWordMatcher(["代开发票"]);
    const hits = matcher.scan("这里可以代开发票请联系");
    expect(hits).toHaveLength(1);
    expect(hits[0].word).toBe("代开发票");
    expect(hits[0].index).toBe(4);
    expect(hits[0].compact).toBe(false);
  });

  // 测试点：英文词大小写不敏感，词表与文本都按小写归一。
  it("matchesEnglishCaseInsensitively", () => {
    const matcher = new SensitiveWordMatcher(["SpamWord"]);
    expect(matcher.contains("this contains spamword here")).toBe(true);
    expect(matcher.contains("this contains SPAMWORD here")).toBe(true);
  });

  // 测试点：插入空格或标点的绕过写法应通过压缩扫描命中。
  it("detectsSeparatorEvasionThroughCompactScan", () => {
    const matcher = new SensitiveWordMatcher(["代开发票"]);
    const hits = matcher.scan("代 开 发 票");
    expect(hits.some((hit) => hit.compact)).toBe(true);
    expect(hits.some((hit) => hit.word === "代开发票")).toBe(true);
  });

  // 测试点：同起点重叠时保留最长词，符合“最具体表述”。
  it("prefersTheLongestMatchAtTheSameStart", () => {
    const matcher = new SensitiveWordMatcher(["代开", "代开发票"]);
    const hits = matcher.scan("代开发票");
    expect(hits).toHaveLength(1);
    expect(hits[0].word).toBe("代开发票");
  });

  // 测试点：正常文本不产生误杀。
  it("doesNotFlagCleanText", () => {
    const matcher = new SensitiveWordMatcher(DEFAULT_SENSITIVE_WORDS);
    expect(matcher.contains("周末去江边跑步，顺便记录一下配速")).toBe(false);
    expect(matcher.scan(null, "", undefined)).toEqual([]);
  });

  // 测试点：脱敏把命中区间替换成等长星号，其余字符保持原样。
  it("redactsMatchedRangesInPlace", () => {
    const matcher = new SensitiveWordMatcher(["代开发票"]);
    expect(matcher.redact("前代开发票后")).toBe("前****后");
    expect(matcher.redact("干净文本")).toBe("干净文本");
  });

  // 测试点：空白、单字符词不入表，避免整段文本被误判。
  it("ignoresBlankAndSingleCharacterWords", () => {
    const matcher = new SensitiveWordMatcher(["", "  ", "a", "代"]);
    expect(matcher.size).toBe(0);
    expect(matcher.contains("a 代 任意文本")).toBe(false);
  });

  // 测试点：多段文本一次扫描可覆盖标题/正文/标签的联合校验场景。
  it("scansMultipleFieldsInOneCall", () => {
    const matcher = new SensitiveWordMatcher(["刷单返利"]);
    const hits = matcher.scan("正常标题", "正常正文", null, "刷单返利");
    expect(hits).toHaveLength(1);
    expect(hits[0].word).toBe("刷单返利");
  });
});
