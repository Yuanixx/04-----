import { describe, expect, it } from "vitest";
import { BehaviorEventPayload } from "./behavior-event-payload";

/**
 * 行为事件字段解析与校验测试。
 * 合同点：payload 是消费链路的第一道边界，校验口径必须与 Java 基线完全一致——
 * 任何放宽都会让脏数据流入投影层，任何收紧都会改变 DLQ 门控行为。
 * 覆盖 toLong 数值规范化边界、action/status 大小写与空白容错，
 * 以及必填字段对非法类型的拒绝。
 */
describe("BehaviorEventPayload", () => {
  /**
   * 合同点：requiredLong 把 number/数字字符串规范化为正整数（对应 Java Number.longValue），
   * 向零截断而非四舍五入；缺失/null/NaN/非数值/≤0 一律抛错。
   */
  describe("requiredLong", () => {
    // 测试点：requiredLong 在输入为整数/浮点时应向零截断（对齐 Java Number.longValue）。
    // 预置：id=3 与 id=3.9 两个 payload；步骤：分别解析并取 requiredLong；
    // 预期：3→3 且 3.9→3（而非 4），防止误改成 Math.round 破坏 Java 对齐。
    it("accepts integer numbers and truncates floats like Java Number.longValue", () => {
      expect(
        BehaviorEventPayload.parse(JSON.stringify({ id: 3 })).requiredLong(
          "id",
        ),
      ).toBe(3);
      // 守护截断契约：3.9 必须得 3 而非 4，防止误改成 Math.round 破坏 Java 对齐。
      expect(
        BehaviorEventPayload.parse(JSON.stringify({ id: 3.9 })).requiredLong(
          "id",
        ),
      ).toBe(3);
    });

    // 测试点：requiredLong 在输入为数字字符串时应正常解析（"42"→42）。
    // 预置：id="42" 的 payload；步骤：解析并取值；
    // 预期：返回 42——部分上游 topic 以字符串承载 ID，不能一刀切拒绝。
    it("accepts numeric strings", () => {
      expect(
        BehaviorEventPayload.parse(JSON.stringify({ id: "42" })).requiredLong(
          "id",
        ),
      ).toBe(42);
    });

    // 测试点：requiredLong 在缺失/null/非数值串/0/负数五类输入下应统一拒绝。
    // 预置：五种非法 payload；步骤：逐一调用并捕获异常；
    // 预期：错误文案均为 "id must be a positive integer"（统一出口且与 Java 对齐）。
    it("rejects missing, null, NaN and non-numeric values", () => {
      // 各分支断言同一错误文案，守护拒绝路径统一出口并与 Java 文案对齐。
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({})).requiredLong("id"),
      ).toThrow("id must be a positive integer");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ id: null })).requiredLong(
          "id",
        ),
      ).toThrow("id must be a positive integer");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ id: "abc" })).requiredLong(
          "id",
        ),
      ).toThrow("id must be a positive integer");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ id: 0 })).requiredLong(
          "id",
        ),
      ).toThrow("id must be a positive integer");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ id: -7 })).requiredLong(
          "id",
        ),
      ).toThrow("id must be a positive integer");
    });

    // 测试点：requiredLong 在字符串浮点输入下应同样向零截断（"42.9"→42、"3.0"→3）。
    // 预置：两个浮点字符串 payload；步骤：解析取值；
    // 预期：分别得到 42 与 3——字符串路径与 number 路径实现独立，需分别守护。
    it("truncates float strings to the integer part", () => {
      expect(
        BehaviorEventPayload.parse(JSON.stringify({ id: "42.9" })).requiredLong(
          "id",
        ),
      ).toBe(42);
      expect(
        BehaviorEventPayload.parse(JSON.stringify({ id: "3.0" })).requiredLong(
          "id",
        ),
      ).toBe(3);
    });

    // 测试点：requiredLong 在 0.9 输入下应因截断为 0 而被拒绝。
    // 预置：id=0.9 的 payload；步骤：解析取值并捕获异常；
    // 预期：抛 "id must be a positive integer"——截断先于正性判断，
    // "先判正再截断"的错误实现会被此用例暴露。
    it("rejects a float value smaller than 1 after truncation", () => {
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ id: 0.9 })).requiredLong(
          "id",
        ),
      ).toThrow("id must be a positive integer");
    });
  });

  /**
   * 合同点：requiredNonNegativeLong 允许 0（如 dwellMs=0 的心跳事件）、
   * 拒绝负数与不可解析值；与 requiredLong 的唯一差异是下界包含 0。
   */
  describe("requiredNonNegativeLong", () => {
    // 测试点：requiredNonNegativeLong 在 0 与正整数输入下应原样放行。
    // 预置：v=0 与 v=1 两个 payload；步骤：解析取值；
    // 预期：分别返回 0 与 1（0 是合法下界）。
    it("accepts zero and positive integers", () => {
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ v: 0 }),
        ).requiredNonNegativeLong("v"),
      ).toBe(0);
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ v: 1 }),
        ).requiredNonNegativeLong("v"),
      ).toBe(1);
    });

    // 测试点：requiredNonNegativeLong 在负数/非数值串/缺失输入下应拒绝。
    // 预置：v=-1、"x" 与缺失三种 payload；步骤：逐一调用并捕获异常；
    // 预期：文案均为 "v must be non-negative"——负时长会污染 total_dwell 统计。
    it("rejects negatives, NaN and missing values", () => {
      expect(() =>
        BehaviorEventPayload.parse(
          JSON.stringify({ v: -1 }),
        ).requiredNonNegativeLong("v"),
      ).toThrow("v must be non-negative");
      expect(() =>
        BehaviorEventPayload.parse(
          JSON.stringify({ v: "x" }),
        ).requiredNonNegativeLong("v"),
      ).toThrow("v must be non-negative");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({})).requiredNonNegativeLong(
          "v",
        ),
      ).toThrow("v must be non-negative");
    });
  });

  /**
   * 合同点：requiredBoolean 仅接受严格布尔；JS 弱真值（"true"/1）必须拒绝，
   * 否则点击信号被噪声放大，直接扭曲 CTR 与冷启动分层判定。
   */
  describe("requiredBoolean", () => {
    // 测试点：requiredBoolean 在严格布尔输入下应双向直通。
    // 预置：flag=true 与 flag=false 两个 payload；步骤：解析取值；
    // 预期：分别返回 true/false——clicked 是曝光转点击的唯一信号源，不允许默认值兜底。
    it("accepts booleans only", () => {
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ flag: true }),
        ).requiredBoolean("flag"),
      ).toBe(true);
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ flag: false }),
        ).requiredBoolean("flag"),
      ).toBe(false);
    });

    // 测试点：requiredBoolean 在 "true"/1 等弱真值输入下应拒绝。
    // 预置：flag="true" 与 flag=1 两个 payload；步骤：解析并捕获异常；
    // 预期：文案均为 "flag must be a boolean"，拦截 JS 惯性真值转换。
    it("rejects strings and numbers", () => {
      expect(() =>
        BehaviorEventPayload.parse(
          JSON.stringify({ flag: "true" }),
        ).requiredBoolean("flag"),
      ).toThrow("flag must be a boolean");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({ flag: 1 })).requiredBoolean(
          "flag",
        ),
      ).toThrow("flag must be a boolean");
    });
  });

  /**
   * 合同点：requiredAction 大小写与首尾空白归一化为 add/remove 二值枚举；
   * 归一化让历史生产者的脏写法与规范消息同口径，白名单外动作一律拒绝。
   */
  describe("requiredAction", () => {
    // 测试点：requiredAction 在大小写/空白变体输入下应规范化为小写枚举。
    // 预置："ADD"、" Add "、"REMOVE" 三种 payload；步骤：解析取值；
    // 预期：分别得到 "add"/"add"/"remove"。
    it("normalizes case and surrounding whitespace", () => {
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ action: "ADD" }),
        ).requiredAction(),
      ).toBe("add");
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ action: " Add " }),
        ).requiredAction(),
      ).toBe("add");
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ action: "REMOVE" }),
        ).requiredAction(),
      ).toBe("remove");
    });

    // 测试点：requiredAction 在未知动作与缺失输入下应拒绝。
    // 预置：action="like" 与缺失两种 payload；步骤：解析并捕获异常；
    // 预期：文案均为 "action must be add or remove"。
    it("rejects unknown actions and missing values", () => {
      expect(() =>
        BehaviorEventPayload.parse(
          JSON.stringify({ action: "like" }),
        ).requiredAction(),
      ).toThrow("action must be add or remove");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({})).requiredAction(),
      ).toThrow("action must be add or remove");
    });
  });

  /**
   * 合同点：requiredNoteStatus 归一化为大写枚举 PENDING/APPROVED/REJECTED/DELETED；
   * 白名单外状态拒绝且错误信息携带原值，便于 DLQ 排查脏数据来源。
   */
  describe("requiredNoteStatus", () => {
    // 测试点：requiredNoteStatus 在大小写/空白变体输入下应规范化为大写枚举。
    // 预置："pending"、" Approved "、"REJECTED" 三种 payload；步骤：解析取值；
    // 预期：分别得到 "PENDING"/"APPROVED"/"REJECTED"。
    it("normalizes case and whitespace to uppercase enums", () => {
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ status: "pending" }),
        ).requiredNoteStatus(),
      ).toBe("PENDING");
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ status: " Approved " }),
        ).requiredNoteStatus(),
      ).toBe("APPROVED");
      expect(
        BehaviorEventPayload.parse(
          JSON.stringify({ status: "REJECTED" }),
        ).requiredNoteStatus(),
      ).toBe("REJECTED");
    });

    // 测试点：requiredNoteStatus 在不支持的状态与缺失输入下应拒绝。
    // 预置：status="ARCHIVED" 与缺失两种 payload；步骤：解析并捕获异常；
    // 预期：文案分别为 "Unsupported note status: ARCHIVED" 与
    // "Unsupported note status: undefined"——报错携带原值，是 DLQ 排查脏数据来源的关键线索。
    it("rejects unsupported statuses", () => {
      expect(() =>
        BehaviorEventPayload.parse(
          JSON.stringify({ status: "ARCHIVED" }),
        ).requiredNoteStatus(),
      ).toThrow("Unsupported note status: ARCHIVED");
      expect(() =>
        BehaviorEventPayload.parse(JSON.stringify({})).requiredNoteStatus(),
      ).toThrow("Unsupported note status: undefined");
    });
  });

  /**
   * 合同点：parse 是唯一构造入口——坏 JSON 抛 SyntaxError 交由监听入口进 DLQ；
   * 非对象顶层（数组/标量/null）同样拒绝；未声明字段保留可读，前向兼容新版生产者。
   */
  describe("parse", () => {
    // 测试点：parse 在输入为非法 JSON 时应抛 SyntaxError 供 DLQ 流程捕获。
    // 预置：字符串 "not-json"；步骤：调用 parse；
    // 预期：抛出 SyntaxError（消费侧据此路由到死信队列）。
    it("propagates malformed JSON as an error for the DLQ flow", () => {
      expect(() => BehaviorEventPayload.parse("not-json")).toThrow(SyntaxError);
    });

    // 测试点：parse 在含额外字段的输入下应保留字段并可通过 get 访问。
    // 预置：含 extra 嵌套对象的 payload；步骤：解析后 get("extra")；
    // 预期：返回完整对象 {a:1}——前向兼容未知字段不丢失。
    it("keeps arbitrary extra fields accessible via get", () => {
      const payload = BehaviorEventPayload.parse(
        JSON.stringify({ id: 1, extra: { a: 1 } }),
      );
      expect(payload.get("extra")).toEqual({ a: 1 });
    });
  });
});
