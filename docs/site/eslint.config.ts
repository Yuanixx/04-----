/**
 * ESLint flat 配置（TypeScript 版本；由 ESLint 9.20+ 原生加载）。
 *
 * WHY: typescript-eslint 8.x 在运行时显式拒绝 TS 7.0（官方限制，
 * https://github.com/typescript-eslint/typescript-eslint/issues/10940），
 * 连 TS 解析器都无法加载，因此 TS 文件不经过 ESLint。
 * 类型与代码质量由 next build 内置 TypeScript 7 编译器（tsconfig strict）
 * 与 prettier 把关；本配置只覆盖构建脚本 / QA 脚本等纯 JS 文件。
 */
import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';

export default defineConfig([
  globalIgnores([
    '**/.next/**',
    '**/out/**',
    '**/node_modules/**',
    '**/src/generated/**',
    'src/**/*.{ts,tsx}',
    'tests/**/*.ts',
  ]),
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    ...js.configs.recommended,
  },
  {
    files: ['**/*.mjs'],
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
]);
