/**
 * Vitest 全局配置：统一收集 src 与 tests 两处的单元测试，
 * 纯 Node 环境运行（后端无 DOM 依赖），不注入全局测试 API。
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 同时覆盖模块内测试（src/**/*.spec.ts）与跨模块集成测试（tests/）。
    include: ['src/**/*.spec.ts', 'tests/**/*.spec.ts'],
    // 纯 Node 环境：无 jsdom，测试直接跑在 Node 运行时上。
    environment: 'node',
    // 不启用 globals：describe/it/expect 必须显式 import，保持类型检查友好。
    globals: false,
    // 单测超时 10s：容纳含真实异步等待（如并发调度）的用例。
    testTimeout: 10000,
  },
});