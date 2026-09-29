/**
 * @file concurrency.ts
 * @brief 固定并发上限的异步映射工具。
 * @description 以 worker 池模式把可能达到数百规模的并行调用限制在受限连接
 *          （Redis 等）可承受的并发内；结果顺序与输入顺序一致，单个元素的
 *          失败向上传播，由调用方决定兜底或降级。本模块无外部依赖，
 *          被 feed/recommend 等高频路径共享使用。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  // 预分配定长结果数组：worker 按各自抢到的 index 写入，
  // 因此输出顺序天然与输入一致，与完成先后无关。
  const results = new Array<R>(items.length);
  // 并发上限夹取：至少 1（防 limit<=0 死循环），至多元素数（避免创建多余空 worker）。
  const effectiveLimit = Math.max(1, Math.min(limit, items.length));
  // 所有 worker 共享的任务游标：取号与自增之间没有 await，
  // 在单线程事件循环下是原子的，不会重复分发同一 index。
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next;
      if (index >= items.length) {
        break;
      }
      next += 1;
      // index < items.length 由循环条件保证；tsconfig 已启用 noUncheckedIndexedAccess，
      // 非空断言仅为显式表达该不变量。
      results[index] = await mapper(items[index]!, index);
    }
  };
  // 任一 worker 抛错即整体 reject（失败向上传播，由调用方兜底/降级）；
  // 其余 worker 在当前 await 完成后因游标越界自然退出。
  await Promise.all(Array.from({ length: effectiveLimit }, () => worker()));
  return results;
}
