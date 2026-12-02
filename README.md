# 内容社区与推荐系统

> TypeScript/NestJS 模块化后端 + Next.js Web + React Admin + Python 推荐训练/推理。仓库用于本地开发、集成验证和作品集演示；“有代码”不等于“已生产化”。

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6)](https://www.typescriptlang.org/)
[![NestJS](https://img.shields.io/badge/NestJS-11-E0234E)](https://nestjs.com/)
[![Next.js](https://img.shields.io/badge/Next.js-16.2-000000)](https://nextjs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16%20%2B%20pgvector-336791)](https://www.postgresql.org/)
[![CI](https://github.com/Yuanixx/04-----/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Yuanixx/04-----/actions/workflows/ci.yml)

## 先看这里

想快速浏览时直接打开 [离线文档网页](./docs/index.html)；它把当前状态、唯一主任务、常用入口和全部分类收敛在一个页面中，并支持 `file://` 直接阅读。

| 目标 | 唯一入口 |
|------|----------|
| 第一次启动、手机访问、停止服务 | [快速开始](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/01-%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B.md) |
| 当前实现、完成度和边界 | [实现状态](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md) |
| 可复现命令、测试结果和未执行项 | [验收矩阵](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md) |
| 架构机制和设计决策 | [系统架构](./docs/02-%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84/README.md) |
| 全部文档的网页入口 | [docs/index.html](./docs/index.html) |
| 文本版阅读规则 | [docs/README.md](./docs/README.md) |

## 仓库状态与安全基线

- 仓库只保留可复现的源码、文档与验收报告；调试产物、第三方截图、会话记录与访问日志不入库，文档与脚本中的本机路径统一为可配置占位符。
- 仓库内不含任何真实凭证：出现的连接串、口令与邮箱都是本地开发默认值或 `@example.invalid` 占位符。真实密钥只能通过环境变量或 GitHub Secrets 提供，不要写入源码、日志或文档。
- 公开数据集的原始文件不入库；使用前必须自行复核来源条款、许可与个人数据合规性。
- 测试、构建、模型训练与验收都以 [GitHub Actions](https://github.com/Yuanixx/04-----/actions/workflows/ci.yml) 的远端运行为准；本地结果不替代远端证据。

## 运行结构

```text
Next.js Web ───────┐
React/Vite Admin ──┼─ REST/JWT ── NestJS/TypeScript（8082）
                   │                  │
                   │                  ├─ PostgreSQL + pgvector
                   │                  ├─ Redis
                   │                  └─ Kafka
                   │
                   └──────────────► FastAPI model serving（8000）
                                  ▲
                           Python training / MLflow / MinIO
```

React/Vite Admin 是唯一运营后台，默认运行在 `http://localhost:3001`；Next Web 的
`/admin` 只按服务端 `ADMIN_APP_URL` 重定向，不再维护第二套管理界面。

TS 后端按领域拆分为 `user`、`note`、`social`、`feed`、`search`、`recommend` 和 `admin`（见 `backend/ts-app/src/`）。
默认搜索走 PostgreSQL；Elasticsearch 适配器保留在源码中但尚未完成启用验收。媒体默认写本地开发目录，业务 MinIO/S3 适配器和 CDN 尚未完成。

## 当前能力摘要

- 认证：BCrypt、access/refresh JWT、Redis refresh-session CAS 轮换、撤销和 RBAC。
- 内容：笔记、九图元数据、标签、可见性、审核任务和公开详情。
- 社交：点赞、关注、评论/二级回复；PostgreSQL 是关系事实源，事件和缓存是派生数据。
- Feed/推荐：Session、七路召回、粗排/精排降级、重排、可见性过滤和游标分页。
- 搜索/运营：数据库搜索、搜索历史、审核、用户管理、配置历史/回滚和基础实验分桶。

完成度、原型限制和未实现目标只写在 [实现状态](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md)，不要在这里复制一份会漂移的清单。

## 常用验证

```bash
# TS 后端（backend/ts-app）
cd backend/ts-app
npm ci
npx tsc -p tsconfig.json --noEmit
npx vitest run
npm run build

# Next.js Web
cd frontend/apps/web
npm ci
npx tsc --noEmit --incremental false
npm run build
npm run test:e2e

# 独立 Admin
cd frontend
pnpm install --frozen-lockfile
pnpm --dir apps/admin check
```

完整 Docker、数据库迁移、ML 和验收命令以 [验收矩阵](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md) 为准；不要从旧审计或聊天记录复制命令。

TS 后端本地运行需要 `.env` 提供两把不同的 32+ 字节 `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET`。示例变量见 [.env.example](.env.example)。

## 目录速览

```text
frontend/apps/web/       Next.js 用户端与 `/admin` 跳转入口（npm）
frontend/apps/admin/     React/Vite 唯一运营后台（pnpm）
backend/ts-app/          NestJS/TypeScript 模块化后端
backend/scripts/         API 黑盒验收与数据工具
ml/                      训练、特征和 FastAPI serving
infra/                   Docker 与 MLOps 基础设施
docs/                    文档唯一总入口
artifacts/               可追溯验收报告（截图与调试产物不入库）
```

## 文档与代码注释

跨模块的“为什么”放 `docs/02-系统架构/`，目标设计放 `docs/04-设计规范/`，运行证据放 `docs/01-项目手册/03-验收矩阵.md`；类、函数、React effect 的局部不变量留在源码注释中。详细规则见 [文档导航](./docs/README.md) 和 [源码注释规范](./docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/06-%E4%BB%A3%E7%A0%81%E6%B3%A8%E9%87%8A%E8%A7%84%E8%8C%83.md)。

## License

仓库当前没有 `LICENSE` 文件。公开可见不等于授权使用：在补充明确许可前，不应把本项目标为 MIT，也不应假定可按某个开源许可证对外分发。
