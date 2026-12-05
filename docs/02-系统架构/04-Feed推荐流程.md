# Feed 推荐流程

> 本文描述 2026-12-05 的当前 TS 主链路，不把目标设计写成已上线能力。

## 一句话口径

Feed 有“Session 快照 → 八路召回 → 粗排/精排 → 重排 → DB 二次过滤 → 游标分页”的可运行闭环。模型不可用时使用确定性统计降级，不生成随机分数。向量召回读取离线训练并导出的双塔空间，不再使用在线哈希占位向量；这条链路已由 CI `recall-two-tower` 在真实 pgvector 上验收，但仍不等于生产发布。

## 请求与快照时序

```text
POST /api/v1/feed/session
  └─ Redis feed:session:{sessionId}
     userId / expiresAt / cursor，TTL 30 min

GET /api/v1/feed?sessionId=...&cursor=...&pageSize=...
  ├─ 校验 session 存在、未被其他用户冒用，并续期
  ├─ 若本 session 尚无结果：
  │    八路并行召回 → 归一化/加权/去重
  │    → 50D 粗排 → Top 500 → 500D 精排
  │    → 六目标融合 → 重排
  │    → Redis List 保存本 session 的稳定结果快照
  ├─ 按 offset cursor 从同一快照切片
  ├─ 批量聚合 Note/User/封面/点赞/评论
  ├─ 再次剔除非 APPROVED/PUBLIC 内容
  └─ 写 session seen 与 user read_notes，返回 nextCursor/hasMore

POST /api/v1/feed/refresh?sessionId=...
  └─ 删除 session seen 与结果快照，保留 sessionId 后重跑第一页
```

匿名 Session 的 owner 记为 `0`，只能被匿名请求使用；登录用户不能借用匿名或其他用户的 Session。第一页生成的排序结果存入 `feed:session:{sessionId}:results`，后续分页不重新召回，因此分页顺序稳定且不会因每页重排而重复。同一 Java 实例内按 session 条带锁串行化首次构建和刷新，避免并发首屏交错覆盖 Redis List；多实例同时命中同一 session 仍需要后续的分布式协调。

## 八路召回

| channel | 当前数据源 | 路内逻辑 | 边界 |
|---------|------------|----------|------|
| `hot` | Redis `rec:hot:last_24h` | 按热度倒序 | 依赖行为消费者更新池；最终可见性由重排/Feed DB 检查兜底 |
| `vector` | pgvector `two-tower-v1` 空间 → 热门 → 近期 DB | 同空间 user/note 128D cosine；无用户向量时用最近正反馈笔记做种子近邻；再退回 `rec:hot:last_24h` 与 72 小时时效分 | 向量只由离线 `export_recall_index.py` 整批写入；新笔记在下一批导出前不进入该路 |
| `semantic` | pgvector `sem-ngram-v1` 空间 | 用户向量 ANN；无用户向量时用最近一条正反馈笔记作种子做 item-to-item 近邻 | 向量由离线 `build_semantic_index.py` 产出；与 `vector` 共用 `AnnRepository`，按 `model_name` 隔离 |
| `follow` | PostgreSQL `follow` + `note` | 关注作者近 7 天公开已审核笔记，指数时间衰减 | SQL 直查基线，尚无大规模 fan-out 缓存 |
| `new_note` | Redis `rec:cold:tier1/2/3` | 三层 ZSet 均以创建时间戳排序，召回时读取统计哈希按时效/CTR 加权 | 是规则冷启动，不是完整流量预算系统 |
| `tag` | Redis 用户标签兴趣 + `note_tag` | Top 标签匹配近 7 天公开已审核笔记 | 用户兴趣依赖互动事件持续更新 |
| `itemcf` | Redis `rec:itemcf:sim:{noteId}` → PostgreSQL `user_like` | 离线相似表优先，空表或读取失败回退在线共现；多种子取最高分 | 离线表由 `build_itemcf.py` 产出（时间衰减共现 + 余弦归一 + top-K） |
| `explore` | Redis tier1 + 笔记统计 | 选择 72 小时内、点击低于阈值的新内容，按 `Beta(1+点击, 1+未点击)` 做 Thompson 采样排序 | 后验直接复用笔记统计，没有独立曝光仓库与离线回放 |

`RecallOrchestrator` 对已启用路并行调用，每路都有候选上限和超时；有效分数做 min-max 归一化，再乘运行时权重。合并时按 `noteId` 去重保留最高加权分，最终最多 3,000 条。`RecommendationConfigService` 从 Redis `rec:config` 读取动态权重并做约 5 秒本地缓存，非法文本和 `NaN/Infinity` 会回退默认值。

默认配置：

| channel | max candidates | timeout | 默认权重 |
|---------|----------------|---------|----------|
| hot | 50 | 200 ms | 1.0 |
| vector | 200 | 500 ms | 1.0 |
| semantic | 100 | 300 ms | 0.9 |
| follow | 50 | 200 ms | 0.8 |
| new_note | 50 | 200 ms | 0.6 |
| tag | 100 | 200 ms | 0.7 |
| itemcf | 100 | 300 ms | 0.8 |
| explore | 50 | 200 ms | 0.5 |

这些是本地默认值，不是容量承诺。

## 排序

### 粗排

`FeatureExtractor.extractCoarseFeatures` 为每个候选生成固定 50 维特征，来源包括：

- 召回分、用户/笔记稳定桶；
- Redis 用户活跃、曝光、点击、点赞、收藏、评论及作者/类目统计，并计算贝叶斯平滑率；
- PostgreSQL 笔记类目、作者、创建时间、正文长度；
- 持久化图片数、标签与用户兴趣匹配；
- UTC 小时、周末、最近类目、新鲜度，以及 16 维统一 MD5 交叉 hash。

后端调用 FastAPI `/v1/predict/coarse`，基地址取自 `APP_CONFIG.ml.servingUrl`（`ML_SERVING_URL`，默认 `http://localhost:8000`）。成功时按 XGBoost 分数保留 Top 500；连接、响应或制品不可用时，使用召回分、统计热度和稳定用户-笔记桶计算确定性分数。此前实现把相对路径直接交给 Node `fetch`（浏览器语义才解析相对路径），导致模型服务永远不会被调用、每次都静默走兜底；现已改为绝对地址拼接，并由 `ranking.service.spec.ts` 的 `callsServingWithAbsoluteUrls` 锁定。

### 精排与融合

Top 500 进入固定 500 维特征。前 50 维复用 coarse；`fine-v2` 的后 450 维按六个语义分组真实计算：用户画像 50（计数对数归一、贝叶斯转化率、活跃度、兴趣标签分布桶）、笔记内容 100（图片/正文长度、笔记与作者统计、类目/标签/作者身份桶）、交叉 100（标签交集、类目亲和、类目 CTR、用户×标签/作者/类目桶）、行为序列 100（最近 5 个类目槽位、分布、位置权重、转移与衰减计数）、上下文 50（UTC 小时/星期/时段、时间×类目桶）、统计组合 50（用户与笔记统计差、置信度、量级比）。取值统一在 [0,1]，仍不是完整在线 Feature Store：离线 canonical 交互没有标签/正文/图片列，训练侧这些维度回落 0。

Java 与 Python 共享 `coarse-v1` 和 `fine-v2`：3 组 golden（活跃用户、冷启动、大 ID 高量）的 50D coarse 与 450D fine extension 跨端 float32 逐位相等，且 fine 保持前 50D 不变。这个结果不覆盖 Redis/PG 实时读取与离线聚合的同快照/PIT 对齐，因此两个真实 bundle 仍只是待继续验收的 `candidate`；旧 `fine-hash-v1` 契约与其 ONNX 制品已作废，需按 `fine-v2` 重训。

后端调用 `/v1/predict/fine`（同样走 `ml.servingUrl` 绝对地址）获取六目标分数。非 synthetic MovieLens DCN-V2 ONNX 已在 `recsys-model-serving-final` 返回六目标，`fine-v2` 的 500D 成功/499D 400 契约由 `mlops-contract` 与 `ml/scripts/verify_serving.py` 覆盖；但 Collect/Comment/Share 训练集零正样本，不能把对应输出当作有质量证据的预测。未挂载或调用失败时仍走可复现的统计降级。

`ranking.fusionMode` 选择融合公式。默认 `geometric`：

```text
score = ctr^0.20
      × like^0.20
      × collect^0.30
      × dwell^0.10
      × comment^0.15
      × share^0.05
```

运行时权重会先校验并归一化；无效值回退到默认值。`linear` 模式复刻 X 公开推荐算法的
`Σ weight×P(action)`，默认 ctr 0.274 / like 0.708 / collect 1.0 / dwell 0.05 /
comment 5.0 / share 2.118，并可消费可选负反馈头（notInterested/report/muteAuthor/
blockAuthor/notDwelled）；负分经 `(combined+negativeSum)/totalSum×0.001` 偏移到正区间，
再除以正权重总和压回 0~1 量纲（除法单调，排序不变）。线性权重不做归一化。默认模式是否切换以 `ml/verification/qilin-fusion-2026-12-05.json`
的离线证据为准，不能直接当线上增益。

## 重排与内容安全

当前顺序如下：

1. 从 DB 批量读取候选笔记，立即删除不存在、非 `APPROVED` 或非 `PUBLIC` 的内容。
2. 精确过滤 `user:{userId}:read_notes`；当前是 Redis Set，不是 Bloom Filter。
3. 对用户隐藏类目/作者降权。
4. 对 follow 通道标记的关注作者候选按 `inNetworkBoost` 加权（默认 1.0）。
5. 根据真实 `created_at` 和可配置半衰期融合 freshness。
6. 使用真实 category 和 tags 做 MMR；标签相似度为 Jaccard。
7. 同作者第 k 条按 `(1-floor)×decay^k+floor` 衰减（默认 0.75/0.25），再受作者硬上限与最近 5 条类目窗口限制。
8. 按配置插入运营 pin；pin 也必须通过 `APPROVED + PUBLIC` 检查，且去重。
9. Feed 聚合时再读一次 DB，防止 Session 生成后内容被拒绝、删除或改为私密。

重排配置 `mmrLambda`、`authorDiversityEnabled`、`authorDiversityDecay`、`authorDiversityFloor`、`maxSameAuthor`、`maxSameCategory`、`inNetworkBoost`、`freshnessHalfLifeHours`、`operationPins`、`operationEvery` 都可由 `rec:config` 动态提供。

## Feed 聚合

`FeedService` 一次批量读取：

- `note`：标题、分类、作者和最新状态；
- `cc_user`：昵称、头像；
- `note_image`：`UPLOADED` 且排序最前的封面；
- `user_like` / `comment`：可见互动计数。

响应项目前包含 `noteId/score/title/coverUrl/authorName/authorAvatar/likeCount/commentCount/category`。批量查询避免逐条 N+1；局部聚合查询失败时会返回空字段或 0，而不是让整页崩溃。

## 状态与事件

笔记发布时是 `PENDING`，不会进入共享推荐池。审核变为 `APPROVED` 后，`note_status_changed` 消费者把内容写入冷启动/热门池；拒绝或删除时从共享池清理，并删除该笔记在所有模型空间下的 `note_embedding` 行。事件流不生成向量：笔记/用户向量由离线训练 + `export_recall_index.py` 整批导出，在线链路只读。即使事件延迟，重排和 Feed 返回前的 DB 过滤仍会阻止内容泄露。

点赞、评论、收藏、分享、停留等消费者会更新 Redis 统计，部分事件也落 `behavior_event`。Feed 主路径不发布 `exposure_event`，曝光事实直接写 PostgreSQL；客户端可视曝光是独立端点，不经过 Kafka。

## 曝光事实：PAGE 与 CLIENT

`feed_exposure` 有两种来源，语义不能互换：

| source | 写入时机 | 证明什么 | 训练可用 |
|--------|----------|----------|----------|
| `PAGE` | `GET /feed` 组装完一页后 | 服务端把这条笔记放进了返回页 | 否 |
| `CLIENT` | `POST /api/v1/feed/exposure` | 卡片进入可视区 ≥50%、停留 ≥500ms | 是 |

CLIENT 行由前端 `useExposureReporter` 生成：IntersectionObserver 观测瀑布流卡片，`eventId = ${sessionId}:${noteId}` 固定不变，2s 一批上报；服务端按 `(user_id, event_id)` 唯一索引做 `ON CONFLICT DO NOTHING`，返回 `{accepted, duplicate, rejected}`。拒绝来源有四类：字段非法、批内重复、笔记不再是 `APPROVED+PUBLIC`（避免下架内容继续产生负样本）、会话属于其他用户或单批会话数异常（避免把曝光挂到别人的会话上）。

点击/停留/分享走独立端点 `POST /api/v1/behavior/events`（同样必须登录、`(user_id, event_id)` 幂等），写入 `behavior_event` 的 `click`/`dwell`/`share` 行；`eventId = ${sessionId}:${noteId}:${type}`。点击是强证据：前端先补一条 `visibleRatio=1` 的曝光再上报点击，保证点击标签始终有前置曝光；离开视口或页面隐藏时按可视起始时间结算停留，不足 1s 不产生停留事实。曝光队列串行先于行为队列发送，服务端收到点击时曝光行已经落库，归因不依赖时钟容差。like/collect/comment 仍由领域端点 + Kafka 投影产出，客户端不能直报互动。

这条设计修掉的是「返回页面即曝光」的污染：首屏之外的卡片从未进入视口却会被计为曝光，据其生成的未点击负样本会把用户真正喜欢的内容标成负例。PAGE 行保留下来只服务 A/B 分桶完整性（SRM）与位置偏差基数。

### 策略号：policy_version

快照构建时，`RecommendationPolicyService` 把「召回空间 + 排序契约」解析成策略号 `<model@version>|<排序策略>`（如 `two-tower-v1@1|coarse-v1+fine-v2`），写入会话 hash 的 `policyVersion` 字段，并随 `GET /feed` 响应返回。PAGE 行在返回页面时读取该字段；CLIENT 行在上报时按 `sessionId` 回查同一字段。前段来自 `recall.vectorSpaceId` 解析后的真实空间（未知值回退双塔），后段允许运营通过 `rec:config` 的 `ranking.policyVersion` 覆盖，格式非法时回退契约默认值。

客户端不可自报策略号：它决定离线按策略分组时的归属，若能伪造，A/B 与反事实评估就会把不同策略的样本混在一起。会话过期后 CLIENT 行仍会写入（曝光事实本身有效），但 `policy_version` 为空串，表示这批样本无法参与策略对比。

## 当前验收

| 层 | 覆盖 |
|----|------|
| Java 定向测试 | Session 归属、同 session 并发首屏只构建一次、稳定快照分页、重复过滤、过期结果重建；召回归一化/权重；排序确定性 fallback；重排只覆盖可见性与 pin，MMR/疲劳仍缺定向断言 |
| Java→fine live（opt-in） | 当前源码 `FineFeatureBuilder → RestTemplate → recsys-model-serving-final` 通过：500D 返回六目标，499D 返回 400；主应用与 Serving 已重建 |
| API 黑盒脚本 | 他人 Session 403、非法 cursor/pageSize、跨页无重复、刷新、Redis owner/TTL、PG 内容状态检查 |
| 状态 | 黑盒覆盖范围、最近证据和仍未覆盖的故障/性能组合统一见 [验收矩阵](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md) |

## 尚未完成

- 真实训练向量的**周期性重训与灰度切换**：当前由 CI/人工跑批导出，在线可用 `recall.vectorSpaceId` 在 `two_tower`/`semantic` 之间切换，但没有定时作业与按空间的双跑对比；
- 可复现的**有区分度**离线召回评估：`evaluate_recall.py` 已接入 CI 并与热度基线对比，但合成 fixture 上绝对值低于随机水平，只能防退化；需要平台曝光数据重跑才有意义；
- 用平台曝光与完整六目标正负样本重训/评估 DCN-V2，补 candidate/champion 发布和回滚；
- 曝光归因与 PIT 样本：`export_training_events.py` 已按「不晚于互动且最近一次 CLIENT 曝光、窗口 ≤86400s」归因并产出 `events.jsonl`/`notes.jsonl`/`manifest.json`，CI 串起 `pit_join.py` 断言正标签存在；仍缺真实平台数据规模下的归因率基线、按周期导出与训练联调；
- 超出 `coarse-v1` / `fine-v2` 纯公式层的线上快照与离线聚合一致性检查；
- 跨 Session 长期去重、容量/延迟/故障注入压测；
- 广告库存、预算、频控和归因。

训练与制品状态见 [08-训练管道.md](./08-%E8%AE%AD%E7%BB%83%E7%AE%A1%E9%81%93.md)，验证命令见 [验收矩阵](../01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/03-%E9%AA%8C%E6%94%B6%E7%9F%A9%E9%98%B5.md)。
