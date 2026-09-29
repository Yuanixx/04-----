/**
 * @file errors.ts
 * @brief toErrorMessage：任意抛值形态到可读文本的安全转换。
 * @description 穷举 Error/字符串/对象/原始值/循环引用五类输入：对象走 JSON 序列化、原始值 String() 兜底、循环引用降级不抛错。日志与 DLQ 错误摘要路径依赖它保证永不出现 undefined 或二次抛错。
 */
/**
 * 将任意被抛出的值规范化为可读消息。
 * JS 的 throw 不受类型约束，可能抛出字符串、数字、null 等；
 * 对非 Error 抛值直接访问 .message 会得到 undefined。
 * 用于日志与 DLQ 错误摘要，保证任何抛值都有可读描述。
 */
export function toErrorMessage(e: unknown): string {
  // 标准 Error：直接取 message（最常见路径）。
  if (e instanceof Error) {
    return e.message;
  }
  // 旧式 throw "字符串" 用法：原样返回。
  if (typeof e === "string") {
    return e;
  }
  try {
    // 其余抛值（对象/数字/null 等）尝试 JSON 序列化；
    // stringify 对函数、symbol、undefined 返回 undefined，此时退回 String()。
    const serialized = JSON.stringify(e);
    return serialized === undefined ? String(e) : serialized;
  } catch {
    // 循环引用等无法序列化的值：String() 兜底，保证本函数自身永不抛错。
    return String(e);
  }
}
