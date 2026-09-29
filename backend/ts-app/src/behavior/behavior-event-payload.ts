/**
 * @file behavior-event-payload.ts
 * @brief 行为事件载荷解析器：字段级类型规范化与 fail-fast 校验。
 * @description 消费链路第一道边界：requiredLong 向零截断对齐 Java Number.longValue，requiredBoolean 仅接受严格布尔（拦截 JS 弱真值），action/status 大小写与空白容错归一。校验口径与 Java 基线逐字一致——放宽会让脏数据流入投影层，收紧会改变 DLQ 门控行为。JSON 解析失败抛 SyntaxError 供 DLQ 流程捕获。
 */
/**
 * 解析并校验行为事件字段，避免各 topic 对同一字段产生不同的容错口径
 * （对应 Java BehaviorEventPayload）。不导出构造，统一经 parse() 从原始 JSON 创建。
 */
export class BehaviorEventPayload {
  private readonly values: Record<string, unknown>;

  private constructor(values: Record<string, unknown>) {
    this.values = values;
  }

  /** JSON 解析失败或顶层不是对象直接抛错，由监听入口进入 DLQ 流程（对应 ObjectMapper.readValue）。 */
  static parse(message: string): BehaviorEventPayload {
    const parsed: unknown = JSON.parse(message);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Behavior event must be a JSON object");
    }
    return new BehaviorEventPayload(parsed as Record<string, unknown>);
  }

  requiredLong(field: string): number {
    const value = toLong(this.values[field]);
    if (value == null || value <= 0) {
      throw new Error(field + ' must be a positive integer');
    }
    return value;
  }

  requiredNonNegativeLong(field: string): number {
    const value = toLong(this.values[field]);
    if (value == null || value < 0) {
      throw new Error(field + ' must be non-negative');
    }
    return value;
  }

  requiredBoolean(field: string): boolean {
    const value = this.values[field];
    if (typeof value === 'boolean') {
      return value;
    }
    throw new Error(field + ' must be a boolean');
  }

  requiredAction(): string {
    const rawAction = this.values['action'];
    // 大小写与首尾空白容错，保证 'Add' / ' ADD ' 等历史消息与规范消息同口径（对应 Java 规范化逻辑）。
    const action =
      rawAction == null ? '' : String(rawAction).trim().toLowerCase();
    if (!ACTIONS.has(action)) {
      throw new Error('action must be add or remove');
    }
    return action;
  }

  requiredNoteStatus(): string {
    const rawStatus = this.values['status'];
    // 状态按大写枚举比对，容忍小写与空白写法（对应 Java 规范化逻辑）。
    const status =
      rawStatus == null ? '' : String(rawStatus).trim().toUpperCase();
    if (!NOTE_STATUSES.has(status)) {
      throw new Error('Unsupported note status: ' + rawStatus);
    }
    return status;
  }

  get(field: string): unknown {
    return this.values[field];
  }
}

const ACTIONS = new Set(['add', 'remove']);
const NOTE_STATUSES = new Set(['PENDING', 'APPROVED', 'REJECTED', 'DELETED']);

/**
 * 数字规范化 helper：Number 直接取整（对应 Number.longValue()），
 * 字符串 parse 失败返回 null（对应 Long.parseLong 抛 NumberFormatException 后回 null）。
 */
function toLong(value: unknown): number | null {
  if (value == null) {
    return null;
  }
  if (typeof value === 'number') {
    return Math.trunc(value);
  }
  const parsed = Number(String(value));
  if (Number.isNaN(parsed)) {
    return null;
  }
  return Math.trunc(parsed);
}
