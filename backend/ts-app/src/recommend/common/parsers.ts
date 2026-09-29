/**
 * @file parsers.ts
 * @brief 推荐模块共享解析工具：JSON 配置与 Java Map 文本的容错解析。
 * @description 为配置读取器提供 JSON 对象与历史 {k=v} 文本的双格式解析；非法数值返回哨兵而非抛错，由上层决定回退默认值。供 RecommendationConfigService 与召回通道复用。
 */
/**
 * 跨语言容错数值解析（对齐 Java 的 Long.parseLong / Double.parseDouble / Double.valueOf 语义）。
 * JS Number 不识别 Java 的 hex-float 语法（如 "0x1.8p1"），此类文本按非法处理（详见完成报告偏差说明）。
 */

/** 对应 Java Long.parseLong / Long.valueOf 的严格十进制整数解析：可带符号、只允许纯数字，非法即抛错。 */
export function parseLongStrict(text: string): number {
  if (!/^[+-]?\d+$/.test(text)) {
    throw new Error("not an integer: " + text);
  }
  const parsed = Number(text);
  // JS Number 只能精确表示 2^53-1 以内的整数；超出该范围的 Java long 文本无法无损表示，
  // 一律按非法处理，避免下游拿到静默截断的 ID（与 Java 可解析完整 64 位 long 的差异见完成报告）。
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("integer out of safe range: " + text);
  }
  return parsed;
}

/** 对应 Java Double.parseDouble：空串/空白抛错；NaN、Infinity、-Infinity 按 Java 语义原样返回。 */
export function parseDoubleStrict(value: unknown): number {
  const text = String(value);
  if (text.trim() === "") {
    throw new Error("empty");
  }
  if (text === "NaN") return NaN;
  if (text === "Infinity") return Infinity;
  if (text === "-Infinity") return -Infinity;
  const parsed = Number(text);
  if (Number.isNaN(parsed)) {
    throw new Error("not a number: " + text);
  }
  return parsed;
}

/**
 * 对应 Java 中 try/catch 包裹的 Double.parseDouble 容错读取：null 与非法文本回退 0.0；
 * 文本 "NaN"/"Infinity" 等合法 Java 数值原样返回（与 Java 相同，非法时 Java 返回 0.0 而非 NaN）。
 */
export function parseDoubleTolerant(value: unknown): number {
  if (value == null) return 0.0;
  if (typeof value === "number") return value;
  try {
    return parseDoubleStrict(value);
  } catch {
    return 0.0;
  }
}
