# Moment 项目控制台

> **平时只看这一页。** 这里回答四件事：项目是什么、现在做到哪、下一步做什么、怎样证明完成。
> 其他文档都是按需查阅的参考资料，不要求从头阅读。

偏好无需服务的网页浏览时直接打开 [Moment Docs 离线版](./index.html)。它把本页摘要、即时搜索、文档分类和常用命令收敛在一个响应式单页中；Markdown 继续作为详细事实源。

## 项目方向

Moment 的长期目标不是只做一个小红书式网站，也不是堆更多推荐模型，而是：

> **提供一条可运行、有明确默认主张的内容推荐链路，并用 Moment 内容社区作为真实参考接入。**

默认推荐路径是项目核心：

```text
内容 / 用户 / 真实交互
        ↓
统一数据契约与可见性校验
        ↓
多路候选生成（召回）
        ↓
粗排 → 精排 → 业务重排
        ↓
稳定 Feed 快照与 API 返回
        ↓
真实曝光 / 点击 / 六目标反馈
        ↓
无泄漏训练、离线评估、模型发布
```

当前仓库同时包含两层：

| 层 | 当前作用 | 边界 |
|---|---|---|
| 推荐核心 | 八路召回、排序、重排、特征契约、训练和 serving | 这是需要持续收敛的默认路径 |
| Moment 参考应用 | 用户、笔记、社交、搜索、运营、Web/Admin | 用真实产品链路验证推荐核心，不代表核心只能服务这个 App |

RecBole、XGBoost、DCN-V2、SVD、Two-Tower、pgvector、Kafka 都只是实现组件，不是项目身份。以后可以增加新模型、`subscription_recall`、SDK 或分布式 runtime，但未启用者不应承担额外复杂度。

## 当前状态

最后更新：**2026-12-05**。

| 范围 | 状态 | 当前事实 |
|---|---|---|
| TS 后端（NestJS） | 可构建 | `backend/ts-app`：`tsc --noEmit` 0 错误，spec 数量与通过数以 CI `backend-ts` 为准；认证、内容、社交、Feed、推荐、搜索和运营均有实现 |
| 推荐在线链路 | 可运行基线 | Session → 八路召回 → 50D 粗排 → 500D 精排 → 重排 → 快照分页；向量召回读离线训练并导出的 `two-tower-v1` 空间，CI `recall-two-tower` 验收全链 |
| 推荐训练 | 工程基线 | XGBoost、SVD、Two-Tower、DCN-V2 脚本存在；SVD/Two-Tower 已按时间切分且只用明确正反馈拟合；`export_recall_index.py` 把训练产物写成 pgvector 空间 |
| 模型服务 | 可降级 | FastAPI coarse/fine 契约存在；模型不可用时后端使用确定性 fallback |
| Web | 可构建 | Next.js production build 通过；真实 cursor 分页已接入，仍有 demo fallback 和真实联调缺口 |
| Admin | 可构建 | typecheck、11 个 Vitest 和 Vite build 通过；CI `admin-live-smoke` 已固化真实登录 + 看板 + 四个业务页 + 登出的浏览器门禁 |
| Web 浏览器门禁 | 可构建 | CI `frontend` 在生产构建上跑桌面/移动双矩阵 Playwright（`PW_USE_PRODUCTION=1`），含首页、搜索、详情、发布、SEO 与无障碍回归 |
| 完整运行态 | 本轮未验证 | Docker Desktop 未启动，因此当前 HEAD 的 Compose、API 黑盒和真实 serving 未重跑 |
| 生产发布 | 未完成 | 没有可信平台曝光闭环、PIT 样本、champion 与容量证据（许可口径已定：本项目不开源，不提供 LICENSE） |

本轮已经修复的关键问题：

- 冷启动 tier1/2/3 统一保存创建时间，晋级后不会被误判成 1970 年过期。
- SVD 和 Two-Tower 不再把未点击 `view` 当正样本，并且先切分再拟合训练段。
- 空用户/物品 ID、非 128D 召回制品和运行时 `NaN/Infinity` 配置会被拒绝或安全回退。
- 私密、待审、拒绝内容不能被点赞、评论或匿名读取评论；回复树禁止跨笔记和三层嵌套。
- 同一后端实例内，并发首屏只构建一次 Feed 快照。
- 排序特征的图片数和标签改为批量 SQL，不再逐候选查询。
- pgvector 瞬时写入失败不再永久关闭本进程写入；事件重放可再次执行幂等 upsert。
- 在线不再生成 128 维哈希占位向量：`note_embedding`/`user_embedding` 只由离线脚本（语义空间、双塔空间）写入，向量召回按 `model_name + model_version` 严格隔离读取，缺数据时降级而不是混算。
- Follow/Explore 和 freshness 时间语义已修正，匿名搜索不再写共享个人历史。
- Web 使用同源 API 构建，首页消费 Feed cursor；静态预览不再伪造真实详情链接。

完整能力边界仍可查 [实现状态](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md)，但日常不需要先读它。

## 现在要干嘛

### 唯一主任务：补齐可信反馈数据闭环

当前系统能返回推荐，但“返回到客户端”不等于“用户真实看见”。不能在 `GET /feed` 时直接把整页当曝光，否则会制造错误负样本。

进度（1–4 见 run [47433741887](https://github.com/Yuanixx/04-----/actions/runs/47433741887)，5 见 run [47436199623](https://github.com/Yuanixx/04-----/actions/runs/47436199623)，6 见 run [47437204893](https://github.com/Yuanixx/04-----/actions/runs/47437204893)，均全绿）：

1. ✅ **曝光契约**：`POST /api/v1/feed/exposure`（必须登录，≤50 条/批）。事件含 `eventId`、`noteId`、`sessionId`、`position`，可选 `dwellMs`/`visibleRatio`；实验、桶位与策略号由服务端在落库时补齐，不信任客户端自报。策略号格式 `<召回空间 model@version>|<排序策略>`（如 `two-tower-v1@1|coarse-v1+fine-v2`），随 `GET /feed` 返回并落到 `feed_exposure.policy_version`；run [47438627758](https://github.com/Yuanixx/04-----/actions/runs/47438627758) 在真实 PG 上断言 PAGE/CLIENT 逐行一致且他人会话 rejected=2。
2. ✅ **幂等事实落库**：`(user_id, event_id)` 唯一索引 + `ON CONFLICT DO NOTHING`；`source` 区分 `PAGE`（返回即候选）与 `CLIENT`（可视确认），训练只读 CLIENT。
3. ✅ **行为归因**：`POST /api/v1/behavior/events`（必须登录，≤50 条/批）承接客户端直报的 click/dwell/share，按 `(user_id, event_id)` 幂等写入 `behavior_event` 并复核笔记可见性；like/collect/comment 继续走领域端点，由服务端在事务后产出。`backend/scripts/export_training_events.py` 按「不晚于互动且最近一次 CLIENT 曝光、窗口 ≤86400s」归因；没有曝光前置的互动按类型丢弃并计数，不进入正样本。run [47440201894](https://github.com/Yuanixx/04-----/actions/runs/47440201894) 验证 `samples=6/positives=4/labels=ctr,dwell,like,share`。
4. ✅ **PIT 训练样本**：`events.jsonl`/`notes.jsonl`/`manifest.json` 逐字节确定，接 `pit_join.py` 生成只用曝光前特征的样本；CI 断言同时存在 view 负样本与归因正标签。
5. ✅ **锁定模型制品**：`bundle_manifest.json` 记录逐文件 sha256、特征契约、数据指纹与 `bundle_sha256`；serving 启动重算，`REQUIRE_BUNDLE_MANIFEST=true` 时缺清单或任何不一致都拒绝加载，`/health` 暴露指纹供对账。run [47436199623](https://github.com/Yuanixx/04-----/actions/runs/47436199623) 验证了锁定、校验、篡改必失败与强校验启动。
6. ✅ **完成发布门禁**：`promotion_gate.py`/`promote_model.py` 强制 shadow → canary → champion 逐级晋级，前置记录阶段与 `bundle_sha256` 必须一致；证据要求 `decision=promote`、五道门禁全过、样本量达标，`promote` 与门禁失败并存判为自相矛盾；审批人与工单必填，只有 `champion --apply` 才写 MLflow 证据标签并移动 alias。run [47437204893](https://github.com/Yuanixx/04-----/actions/runs/47437204893) 断言「未经证明的证据拿不到晋级记录、门禁冲突被拒、全通过可晋级」。晋级后的止损也已落地：`ml/scripts/canary_rollback.py` 按 CTR 显著性、停留与点赞率判定劣化并把实验 `traffic` 置 0（等价于全部回 control），CI `search-es` 用真实 Redis + 后端分桶验证「候选桶存在 → 回滚 → 同一批用户全部回到 control → 管理端可读回原因」；仍缺的是把真实线上曝光/互动指标接入该判定（当前需外部导出指标快照）。

完成标准：

```text
浏览器真实曝光一条内容
  → 事件只落一次事实
  → 后续行为正确归因
  → PIT 样本可重建且 hash 稳定
  → 训练产物可追溯
  → 后端/Serving 版本契约一致
  → 离线与 shadow 证据通过后晋升 champion
```

### 后续任务

只有主任务完成后，才按以下顺序继续：

1. 用平台真实曝光和完整六目标样本替换 MovieLens/hash 基线。
2. 建真实离线 ItemCF/用户与物料 embedding，并关联 DVC/MLflow 版本。
3. Web 不再默认依赖 demo 假内容：`NEXT_PUBLIC_ENABLE_DEMO_CONTENT` 默认关闭，首页首屏、精选轮播、搜索发现位与本地搜索兜底都不再注入静态笔记（CI 的纯前端 e2e 显式开启该变量以断言布局）；Feed 游标翻页与 refresh token 已实现；Admin live E2E 已入库并在 CI `admin-live-smoke` 运行，可继续扩展到故障与安全矩阵。
4. MinIO 上传/匿名回放已接入并在 `recall-two-tower` 做真实对象存储验收（run 47444490327）；孤儿清理已有 `backend/scripts/cleanup_media_orphans.py`（双向对账、默认 dry-run、24h 宽限期），缩略图/转码与恶意文件扫描仍未实现。
5. 为 ES 索引对账接入周期调度与告警：`reconcile_es.py` 已可对账 missing/stale/orphan（默认 dry-run）；Kafka→ES 写入、坏事件死信、毒丸重放与停放已在 CI `search-es` 真实 broker 上验收（run 47451875079），事务性 outbox 的单测已覆盖、真实 broker 链路待下一次 `search-es` 复验；启用态查询由同一 job 覆盖。
6. 增加第二个业务接入场景，证明推荐核心不依赖 Moment 内容模型。
7. 许可与贡献口径已定：本项目不开源，不添加 `LICENSE`、安全说明与贡献指南；对外分发或授权由所有者单独出具文件，不再作为本仓库的交付项。

## V1 完成标准

达到以下条件才可以称为“可对外演示的 V1”：

- [x] TS/NestJS 模块化后端、Web、Admin、Python ML/serving 已形成工程结构。
- [x] 召回、粗排、精排、重排和 Feed 快照主链可运行并可降级。
- [x] canonical interaction、50D、500D、128D 契约已有自动测试。
- [x] 认证、公开内容门禁和社交关系事实源有基础测试。
- [ ] 当前 HEAD 的完整 Compose 和 API 黑盒验收可重复通过。
- [ ] 真实曝光、六目标反馈和幂等重放闭环通过。
- [ ] PIT 样本与在线快照逐维一致性通过。
- [ ] 至少一个真实召回制品和一个真实排序制品达到预设离线阈值。
- [ ] shadow/canary/回滚证据完整，并存在受控的 `champion`。
- [x] 默认启动不展示 demo 假内容：`NEXT_PUBLIC_ENABLE_DEMO_CONTENT` 默认关闭，首页首屏/精选轮播/搜索发现位/本地搜索兜底均不再注入静态笔记。
- [ ] Web 交互的浏览器回归：Feed 游标分页与曝光上报已在 `recall-two-tower` 验收，点赞/收藏/评论/关注已接入接口层端到端验收（`tests/acceptance/social/verify_interactions.py`），Playwright 层的互动回归仍待补。
- [x] 许可与贡献口径已明确：本项目不开源，仓库内不放 `LICENSE`/`CONTRIBUTING`/`SECURITY`，不视为缺口。

## 启动项目

第一次启动只执行下面三步；详细故障处理再看 [首次启动](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/01-%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B.md)。

```powershell
# 1. 从 .env.example 创建 .env，并写入两把不同的 32+ 字节 JWT secret

# 2. 启动基础设施（PostgreSQL/Redis/Kafka；需要排序时再加 ml-serving）
docker compose --env-file .env -f infra/docker/docker-compose.yml -p recsys up -d postgres redis zookeeper kafka

# 3. 启动 TS 后端
Set-Location backend/ts-app
npm ci
npm run dev

# 4. 启动用户 Web
Set-Location ../../frontend/apps/web
npm ci
# 无后端数据时想看演示内容就带上这个变量；不设则首屏为空，只展示真实 Feed
# NEXT_PUBLIC_ENABLE_DEMO_CONTENT=1
npm run dev -- --hostname 0.0.0.0 --port 3000
```

访问：

- Web：`http://localhost:3000`
- 后端 health：`http://127.0.0.1:8082/actuator/health`
- Admin：在 `frontend` 执行 `pnpm --dir apps/admin dev -- --host 0.0.0.0`，访问 `http://localhost:3001`

## 验证改动

日常改动按影响范围运行；准备合并时运行全部门禁。

```powershell
# TS 后端
Set-Location backend/ts-app
npx tsc -p tsconfig.json --noEmit
npx vitest run

# Python ML
Set-Location ../../ml
python -m compileall -q scripts serving tests
python -m pytest -p no:cacheprovider tests -q

# Web
Set-Location ../frontend/apps/web
npx tsc --noEmit --incremental false
npm run build

# Admin
Set-Location ../..
pnpm --dir apps/admin check
```

准备发布时还必须执行完整 Compose、数据库契约、API 黑盒、浏览器 E2E 和真实模型 bundle 验证，命令集中在 [验收矩阵](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md)。

## 什么时候看其他文档

| 你遇到的问题 | 只打开这一份 |
|---|---|
| 第一次启动或服务起不来 | [快速开始](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/01-%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B.md) |
| 想确认某个功能到底有没有实现 | [实现状态](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md) |
| 要运行完整测试或记录验收证据 | [验收矩阵](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md) |
| 要理解某条当前调用链 | [系统架构](./02-%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84/README.md) |
| 要改数据库迁移 | [数据库迁移](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/04-%E6%95%B0%E6%8D%AE%E5%BA%93%E8%BF%81%E7%A7%BB.md) |
| 要运行浏览器 E2E | [前端端到端测试](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/05-%E5%89%8D%E7%AB%AF%E7%AB%AF%E5%88%B0%E7%AB%AF%E6%B5%8B%E8%AF%95.md) |
| 要维护源码注释 | [代码注释规范](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/06-%E4%BB%A3%E7%A0%81%E6%B3%A8%E9%87%8A%E8%A7%84%E8%8C%83.md) |
| 要改模型、数据或 serving | [../ml/README.md](../ml/README.md) |
| 要判断数据集能否使用 | [数据资料](./03-%E6%95%B0%E6%8D%AE%E8%B5%84%E6%96%99/README.md) |
| 要看未来设计 | [设计规范](./04-%E8%AE%BE%E8%AE%A1%E8%A7%84%E8%8C%83/README.md)，注意它不能证明已经实现 |
| 要追溯历史调研或旧审计 | [历史归档](./99-%E5%8E%86%E5%8F%B2%E5%BD%92%E6%A1%A3/README.md)，不要拿历史数字描述当前状态 |

`05-调研资料/`、`04-设计规范/` 和 `99-历史归档/` 都不是日常必读目录。运行与验收文档统一放在 `01-项目手册/`，数据任务只看 `03-数据资料/README.md`。

## 不要现在做

以下内容在出现真实规模、SLA 或故障证据前都属于过度设计：

- 分布式训练框架、Flink、Feast、Triton、KServe、Kubernetes；
- 专用向量数据库 Milvus/Pinecone；
- 为尚未存在的客户端重写 Go/Rust SDK；
- 广告系统、复杂多臂赌博机和千万用户容量架构；
- 继续增加模型，却没有真实曝光、PIT 样本和发布门禁。

接口可以预留扩展点，但默认路径不能因此变复杂。

## 维护规则

1. 任务优先级、V1 勾选项和最新验证摘要先更新本页。
2. 具体能力矩阵只在 [实现状态](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/02-%E5%AE%9E%E7%8E%B0%E7%8A%B6%E6%80%81.md) 维护，不在多份文档复制完整表格。
3. 命令、日期、环境和结果只在 [验收矩阵](./01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md) 记录详细证据。
4. 目标设计必须标明“规划/未实现”；历史资料必须进入 `99-历史归档/`。
5. 新功能先问“是否改变默认路径”；能作为选装插件解决，就不要扩张核心契约。
