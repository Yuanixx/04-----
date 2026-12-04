/**
 * @file sensitive-word.ts
 * @brief 内容安全前置拦截：Trie/DFA 敏感词匹配器与默认词表。
 * @description 发布链路在落库前用 Trie 单遍扫描标题/正文/标签，命中即拒绝，避免违规内容先入库再等人工审核。匹配大小写不敏感，并对“插分隔符绕过”（如“代 开 发 票”）做一次压缩扫描。词表可经 APP_MODERATION_SENSITIVE_WORDS 追加，内置词表只覆盖通用垃圾信息类别。
 */

/** 一次命中：命中词（小写形式）、在该段文本中的起始下标与是否来自压缩扫描。 */
export interface SensitiveWordHit {
  word: string;
  index: number;
  /** true 表示下标基于去掉分隔符后的压缩文本，不能直接用于原地替换。 */
  compact: boolean;
}

/** 敏感词扫描器契约；发布链路只依赖该接口，便于测试替换。 */
export interface SensitiveWordScanner {
  scan(...texts: Array<string | null | undefined>): SensitiveWordHit[];
}

/** Nest 注入 token。 */
export const SENSITIVE_WORD_MATCHER = Symbol("SENSITIVE_WORD_MATCHER");

/**
 * 内置词表：只放通用垃圾信息/诈骗与违禁品类别，业务敏感词必须通过环境变量追加，
 * 避免把可变策略写死在代码里。长度小于 2 的词会被忽略，防止单字误杀。
 */
export const DEFAULT_SENSITIVE_WORDS: readonly string[] = [
  "代开发票",
  "办证刻章",
  "刷单返利",
  "网络赌博",
  "毒品交易",
  "诈骗话术",
  "裸聊",
  "枪支弹药",
];

/** 允许被视为“内容字符”的字符：任意语言文字或数字；其余按分隔符处理。 */
const CONTENT_CHAR = /[\p{L}\p{N}]/u;
/** 单段文本最多返回的命中数，防止超长文本把结果撑爆。 */
const MAX_HITS_PER_TEXT = 10;

/** Trie 节点：子节点表 + 终结点用完整词标记。 */
interface TrieNode {
  children: Map<string, TrieNode>;
  word: string | null;
}

/**
 * 敏感词匹配器（DFA）。
 *
 * <p>复杂度：建表 O(总词长)；单次扫描 O(文本长度 × 最大词长)，与词表规模无关，
 * 因此可以安全地放在同步发布路径上。命中重叠时取同起点的最长词，符合“保留最具体
 * 表述”的直觉，也避免同一位置报多个短词。
 */
export class SensitiveWordMatcher implements SensitiveWordScanner {
  private readonly root: TrieNode = { children: new Map(), word: null };
  private readonly wordCount: number;

  /**
   * @param words 词表；null/空白项被跳过，长度 < 2 的词被忽略
   */
  constructor(words: Iterable<string> = DEFAULT_SENSITIVE_WORDS) {
    let inserted = 0;
    for (const raw of words) {
      if (raw == null) continue;
      const word = raw.trim().toLowerCase();
      if (word.length < 2) continue;
      this.insert(word);
      inserted++;
    }
    this.wordCount = inserted;
  }

  /** 已装载的有效词条数，便于启动自检与测试断言。 */
  get size(): number {
    return this.wordCount;
  }

  /**
   * 扫描若干段文本，返回全部命中（按段顺序、段内下标升序）。
   * 每段先做原样扫描，再做一次去掉分隔符的压缩扫描，用于识别插入空格/标点的绕过写法。
   */
  scan(...texts: Array<string | null | undefined>): SensitiveWordHit[] {
    const hits: SensitiveWordHit[] = [];
    for (const text of texts) {
      if (text == null || text.length === 0) continue;
      hits.push(...this.scanText(text, false));
      const compact = SensitiveWordMatcher.compact(text);
      // 压缩后与原文长度相同说明没有分隔符，重复扫描只会产生重复命中。
      if (compact.length !== text.length && compact.length > 0) {
        hits.push(...this.scanText(compact, true));
      }
    }
    return hits;
  }

  /** 是否命中任一敏感词（发布链路只需要布尔判断时用）。 */
  contains(...texts: Array<string | null | undefined>): boolean {
    return this.scan(...texts).length > 0;
  }

  /** 把所有命中替换成等长星号；压缩扫描命中无法定位原文，只做整体脱敏提示。 */
  redact(text: string | null | undefined): string {
    if (text == null || text.length === 0) return text ?? "";
    const direct = this.scanText(text, false);
    if (direct.length === 0) {
      return this.hasCompactHit(text) ? "*".repeat(text.length) : text;
    }
    const chars = [...text];
    for (const hit of direct) {
      for (let offset = 0; offset < hit.word.length; offset++) {
        chars[hit.index + offset] = "*";
      }
    }
    return chars.join("");
  }

  private insert(word: string): void {
    let node = this.root;
    for (const char of word) {
      const next = node.children.get(char);
      if (next == null) {
        const created: TrieNode = { children: new Map(), word: null };
        node.children.set(char, created);
        node = created;
      } else {
        node = next;
      }
    }
    node.word = word;
  }

  /** 单段文本的 DFA 扫描；同起点保留最长命中。 */
  private scanText(text: string, compact: boolean): SensitiveWordHit[] {
    const lowered = text.toLowerCase();
    const chars = [...lowered];
    const hits: SensitiveWordHit[] = [];
    for (let start = 0; start < chars.length; start++) {
      let node: TrieNode | undefined = this.root;
      let matched: string | null = null;
      let matchedEnd = start;
      for (let cursor = start; cursor < chars.length; cursor++) {
        const char = chars[cursor];
        // cursor < chars.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
        if (char == null) break;
        node = node.children.get(char);
        if (node == null) break;
        if (node.word != null) {
          matched = node.word;
          matchedEnd = cursor + 1;
        }
      }
      if (matched != null) {
        hits.push({ word: matched, index: start, compact });
        // 跳过已命中的区间，避免同一起点继续产出更短的重叠命中。
        start = matchedEnd - 1;
        if (hits.length >= MAX_HITS_PER_TEXT) break;
      }
    }
    return hits;
  }

  private hasCompactHit(text: string): boolean {
    const compact = SensitiveWordMatcher.compact(text);
    return (
      compact.length !== text.length &&
      compact.length > 0 &&
      this.scanText(compact, true).length > 0
    );
  }

  /** 去掉所有非内容字符（空白、标点、符号、emoji），用于识别分隔符绕过。 */
  static compact(text: string): string {
    let result = "";
    for (const char of text) {
      if (CONTENT_CHAR.test(char)) result += char;
    }
    return result;
  }
}
