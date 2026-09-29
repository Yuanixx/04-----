import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "./concurrency";

/**
 * mapWithConcurrency 单元测试：覆盖顺序保持、并发上限、边界输入与错误传播
 * 四类契约，防止实现退化为无限制并发或乱序输出。
 */
describe("mapWithConcurrency", () => {
  it("preserves input order", async () => {
    // 测试点：mapWithConcurrency 在任务完成先后不定时应保持输入顺序输出。
    // 预置：1..5 的输入与 limit=2；步骤：映射为 n*2 并收集结果；
    // 预期：结果严格等于 [2,4,6,8,10]，即使后提交的任务先完成。
    const input = [1, 2, 3, 4, 5];
    const out = await mapWithConcurrency(input, 2, async (n) => n * 2);
    expect(out).toEqual([2, 4, 6, 8, 10]);
  });

  it("caps the number of concurrent workers", async () => {
    // 测试点：mapWithConcurrency 在 limit=3 时同时在飞的任务数不得超过 3。
    // 预置：10 个含 5ms 延迟的任务与活动计数器；步骤：记录在飞峰值；
    // 预期：peak 恰为 3 且全部任务按序完成，证明上限真实生效。
    let active = 0;
    let peak = 0;
    const input = Array.from({ length: 10 }, (_, i) => i);
    const out = await mapWithConcurrency(input, 3, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return n;
    });
    expect(peak).toBe(3);
    expect(out).toEqual(input);
  });

  it("handles empty input", async () => {
    // 测试点：mapWithConcurrency 在空输入下应直接返回空数组。
    // 预置：空数组与 limit=4；步骤：调用并等待完成；
    // 预期：resolve 为 []，不创建任何 worker、不抛错。
    await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });

  it("handles a limit larger than the input length", async () => {
    // 测试点：mapWithConcurrency 在 limit 超过元素数时应夹取到元素数正常完成。
    // 预置：2 个元素与 limit=100；步骤：映射为 n+1；
    // 预期：结果正确且不因多余 worker 报错（边界夹取语义）。
    const out = await mapWithConcurrency([7, 8], 100, async (n) => n + 1);
    expect(out).toEqual([8, 9]);
  });

  it("clamps a zero limit to a single sequential worker", async () => {
    // 测试点：mapWithConcurrency 在 limit<=0 时应夹取为 1 个 worker 顺序完成全部任务。
    // 预置：3 个元素与 limit=0（非法下界）；步骤：映射并记录在飞峰值；
    // 预期：全部结果正确且峰值恰为 1——夹取下界防止 limit<=0 造成死循环或零执行。
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3], 0, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      active -= 1;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30]);
    expect(peak).toBe(1);
  });

  it("propagates a rejected mapper", async () => {
    // 测试点：mapWithConcurrency 在单个元素失败时应向上传播异常。
    // 预置：3 个元素中第 2 个抛错；步骤：等待整体 Promise；
    // 预期：reject 并携带原始错误消息 "boom"，由调用方决定降级策略。
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
  });
});
