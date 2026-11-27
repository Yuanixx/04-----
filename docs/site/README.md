# docs/site — Moment 知识中枢文档站

静态文档站（Next.js 16 + React 19 + TypeScript 7，`next build` 产出 `out/`）。

## 常用命令

```bash
npm run build   # prebuild 先跑数据管线（scripts/build-data.ts → src/generated/site-data.json），再静态导出
npm run test    # vitest 单元测试（tests/）
npm run check   # tsc -p tsconfig.json --noEmit
npx prettier --check .
```

## 代码质量分工与已知限制

- **Prettier**：全量格式化，`npm run format` / `format:check`。
- **ESLint**：只覆盖 `*.mjs` 构建/QA 脚本（当前仓库已无 .mjs 文件，规则保留待未来使用）。
- **TypeScript 侧**：`npm run check`（tsc strict）把关类型。

### ESLint 不覆盖 TS 文件（显式记录，非静默排除）

`eslint.config.ts` 的 ignore 中包含 `src/**/*.{ts,tsx}` 与 `tests/**/*.ts`，原因是：
typescript-eslint 8.x 在运行时显式拒绝 TypeScript 7.0（官方 issue
https://github.com/typescript-eslint/typescript-eslint/issues/10940，连 TS 解析器
都无法加载），并非配置遗漏。

TS 侧的类型与代码质量由以下项把关：

- `tsc --noEmit`（`npm run check`）：`strict` + `noUncheckedIndexedAccess` +
  `exactOptionalPropertyTypes` + `useUnknownInCatchVariables` + `noImplicitOverride`；
- `next build` 内置类型检查；
- Prettier 统一格式；
- `npm run test` / `npm run qa` 行为验证。

**恢复条件**：typescript-eslint 发布支持 TS 7 的版本后，移除此 ignore 并让
`npm run lint` 覆盖 TS 文件。届时若依赖升级，同步更新 `eslint.config.ts`。
