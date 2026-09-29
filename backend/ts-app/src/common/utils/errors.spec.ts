import { describe, expect, it } from "vitest";
import { toErrorMessage } from "./errors";

/**
 * toErrorMessage 单元测试：穷举各类抛值形态（Error/字符串/对象/原始值/
 * 循环引用），保证日志与 DLQ 错误摘要路径上不会出现 undefined 或二次抛错。
 */
describe("toErrorMessage", () => {
  // 测试点：toErrorMessage 在 Error 对象输入下应返回其 message。
  // 预置：new Error("boom")；步骤：调用并取值；预期："boom"。
  it("returns message for Error objects", () => {
    expect(toErrorMessage(new Error("boom"))).toBe("boom");
  });

  // 测试点：toErrorMessage 在字符串抛值下应原样返回。
  // 预置："boom"；步骤：调用并取值；预期："boom"（不额外包装）。
  it("returns string throws as-is", () => {
    expect(toErrorMessage("boom")).toBe("boom");
  });

  // 测试点：toErrorMessage 在普通对象输入下应 JSON 序列化保留字段信息。
  // 预置：{code:42}；步骤：调用并取值；预期：'{"code":42}'，便于排障。
  it("serializes non-Error objects", () => {
    expect(toErrorMessage({ code: 42 })).toBe('{"code":42}');
  });

  // 测试点：toErrorMessage 在原始值（含 null/undefined）输入下应产出可读文本。
  // 预置：7/null/undefined 三种输入；步骤：逐一调用；
  // 预期："7"/"null"/"undefined"——日志与 DLQ 摘要路径不得出现空文本或二次抛错。
  it("stringifies primitive throws", () => {
    expect(toErrorMessage(7)).toBe("7");
    expect(toErrorMessage(null)).toBe("null");
    expect(toErrorMessage(undefined)).toBe("undefined");
  });

  // 测试点：toErrorMessage 在循环引用对象输入下应降级为 String() 而不抛错。
  // 预置：self 引用自身的对象（JSON.stringify 会抛错）；步骤：调用；
  // 预期：不抛出任何异常。
  it("does not throw on circular objects", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    expect(() => toErrorMessage(circular)).not.toThrow();
  });
});
