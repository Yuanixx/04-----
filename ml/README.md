# 推荐系统训练管线

这里包含推荐系统训练、模型导出和推理服务代码。特征维度与 Java 在线契约由跨语言 parity 测试约束。
所有训练脚本既能跑真实数据集也能跑`--smoke-test`生成的合成数据测管线通不通。

## 维度对齐（重点！）
和Java线上特征严格对齐三个数，改了线上线下不一致直接线上事故：
- 粗排：50维，XGBoost用
- 精排：500维，DCN-V2用，前50维就是粗排特征
- Embedding：128维，召回向量用，和pgvector维度一致
- 多任务一共6个目标：点击/点赞/收藏/长停留/评论/分享

## 快速开始
先装依赖，torch是可选的，XGBoost和SVD不需要torch就能跑：
```bash
pip install numpy pandas scikit-learn scipy xgboost fastapi uvicorn
pip install torch onnxruntime  # 跑DCN-V2和双塔的时候再装
```

### 1. 训练XGBoost粗排模型（不需要torch）
```bash
# 冒烟测试，用合成数据跑通流程
python scripts/train_xgboost.py --smoke-test --output-dir /tmp/test_xgb

# 真实数据训练，先导入数据集再训
python scripts/train_xgboost.py --manifest path/to/dataset_manifest.json --output-dir models/xgb
```
输出50维粗排模型，serving直接加载。

### 2. 训练SVD召回模型（不需要torch）
```bash
python scripts/train_svd.py --smoke-test --output-dir /tmp/test_svd
```
输出128维的用户和笔记embedding，还有双向ID映射，召回直接用numpy点积算相似度。

### 3. 训练DCN-V2精排模型（需要torch）
```bash
python scripts/train_dcnv2.py --smoke-test --epochs 3 --output-dir /tmp/test_dcnv2
# 曝光感知：按位置检视概率倒数给曝光加权（需要 position 列）
python scripts/train_dcnv2.py --interactions <csv> --dataset-id qilin/recommendation-v1 \
  --debias ips --epochs 3 --output-dir models/dcnv2_qilin
```
输出500维精排模型，导出ONNX格式给serving用。评估同时给出六目标 AUC、CTR 头的
`ndcg@10` / `recall@10` / `coverage@10`（验证段存在可评估正例时才算，否则非 smoke
训练直接失败，避免用 0 指标冒充效果）。

### 4. 训练双塔召回模型（需要torch）
```bash
# 基线：只用明确正反馈 + batch 内负例
python scripts/train_two_tower.py --smoke-test --epochs 3 --output-dir /tmp/test_two_tower

# 曝光感知：全量物品词表 + 同用户曝光负例 + 位置偏差 IPS 加权
python scripts/train_two_tower.py \
  --interactions <DATASETS_DIR>/Qilin/normalized/recommendation-v1/interactions.csv \
  --dataset-id qilin/recommendation-v1 \
  --item-vocab all --min-item-exposures 5 \
  --negative-mode mixed --negatives-per-positive 2 \
  --debias ips --epochs 2 --batch-size 1024 --output-dir models/two_tower_qilin
```
默认仍是「只正例 + batch 内负例」的旧基线口径，三个开关都要显式打开才会改变目标：
- `--item-vocab all`：训练窗口内曝光过的笔记都进词表（未互动笔记也有向量）；
- `--negative-mode exposure|mixed`：按用户采样「曝光未互动」的笔记当显式负例；
- `--debias ips`：按位置检视概率倒数加权，减轻位置偏差。

训练的 `artifact_metadata.json` 会同时记录 `ndcg@10` / `recall@10` / `coverage@10`
（按 `request_id` 还原请求；无该列时才退回 `(user_id, timestamp)`）和位置偏差报告。

两次训练的词表不同时，各自能打分的验证行也不同，直接比 metadata 里的指标会把
「评估集合不同」当成「模型更好」。用同一批公共验证行做对齐比较：

```bash
python scripts/compare_slate_metrics.py \
  --interactions <DATASETS_DIR>/Qilin/normalized/recommendation-v1/interactions.csv \
  --bundle baseline=models/two_tower_baseline --bundle deep=models/two_tower_qilin \
  --k 10 --output evidence/slate-compare.json
```
它只读 bundle 的 `user_embeddings.npy` / `note_embeddings.npy` / `id_mapping.json`，
不需要 torch，并输出公共行数、各自可打分行数与逐指标差值。

### 真实 bundle 的召回门禁

`evaluate_recall.py` 默认要求 bundle 主键为正整数（与 pgvector 导出约束一致）。
Qilin 等离线研究数据的 `user_idx` 从 0 开始，需要显式开关，不能默认放宽：

```bash
python scripts/evaluate_recall.py \
  --bundle work/tt-deep \
  --interactions <DATASETS_DIR>/Qilin/normalized/recommendation-v1/interactions.csv \
  --allow-zero-based-ids --output-dir work/recall-qilin
```

门禁仍比较模型与热度基线的 NDCG@10 / Recall@50；`--allow-zero-based-ids` 只影响主键
对齐，不改变指标口径，也不关闭「必须优于基线」检查。

Qilin 实测（`tt-feat40-logq`：新特征 + logQ 纠偏 + 同用户正例屏蔽，40 epoch）：纯双塔
ndcg@10 0.001661、recall@50 0.004365，相对旧特征 40 epoch 的 0.000630/0.001428 提升
2.64×/3.06×，但仍落后热度基线 3.10×/1.95×，门禁继续失败。

三个结论必须一起读：

1. **口径修正**。验证段 62.27% 的正反馈物品在训练窗口曝光不足 5 次、不在 26,860 词索引里；
   旧实现把这些「不可召回正例」静默丢弃，指标被抬高 1.8~4.4 倍。现在它们计入分母并判
   miss，召回上限只有 37.73%，所以本文件里的绝对指标不能与旧版本混用。
2. **logQ 是转折点**。消融显示：只开同用户正例屏蔽时 ndcg@10 0.000119（纯特征 0.000087），
   同时开 logQ 才到 0.000918；item 平均余弦与 log1p(训练正反馈数) 的相关系数从 −0.497
   变为 +0.745，top-10 零正反馈物品占比从 47.4% 压到 4.85%。
3. **个性化增益≈0**。热度混合 alpha=2 时 ndcg@10 0.005435（略高于基线 0.005142），但
   recall@50 0.008531 低于基线 0.008533；alpha=1 时 recall@50 反超而 ndcg@10 落后。
   没有 alpha 能同时超过基线，说明当前信号只够复现流行度。Qilin 的 category/author/device
   全为空，每用户平均 13 条正例、每物品 3.8 条，双塔学不到「为什么这个用户喜欢它」。

证据：[`verification/qilin-retrieval-recall-2026-12-05.json`](verification/qilin-retrieval-recall-2026-12-05.json)。

### ItemCF 离线召回质量（`scripts/evaluate_itemcf.py`）

`build_itemcf.py` 只负责产相似表，质量一直没证据。`evaluate_itemcf.py` 复用同一套切分与
分母口径（训练已见剔除、不可召回正例按 miss 计）给 ItemCF 打分：

```bash
python scripts/evaluate_itemcf.py \
  --interactions <Qilin CSV> --top-neighbors 50 \
  --output verification/qilin-itemcf-recall-2026-12-05.json
```

Qilin 全量结果：ndcg@10 **0.000494**、recall@50 **0.001138**，热度基线 0.004949 / 0.007950。
根因是候选池覆盖：种子物品 top-50 邻居的并集只覆盖 2.245% 的可召回正例，91.5% 的用户
一个正确物品都不在池里。也就是说这条通道的召回上限本身只有 ~0.022，低不是打分公式写错。
结论：ItemCF 只能做混合通道的补充，不能替代热度召回。

### 多通道融合离线评估（`scripts/evaluate_feed_fusion.py`）

单通道弱不代表合进 Feed 后没有贡献，所以按线上「多路召回 → 去重 → 融合」的形状离线模拟：
每用户取 hot / vector / ItemCF 各 top-50，比较纯热度、RRF、归一化加权与「只扩池不重排」。

Qilin 实测（三通道并集词表 480,619，可召回正例 55.74%）：

| 方案 | ndcg@10 | recall@50 |
| --- | --- | --- |
| 纯热度 | 0.004840 | 0.007885 |
| 并集仍按热度排序 | 0.004840 | 0.007885 |
| 最优加权 hot=1 / vector=0.1 / itemcf=0.1 | 0.004980 | 0.007885 |
| RRF(k=60) | 0.003332 | 0.006279 |

并集把候选池对留出正例的覆盖率从 0.007483 抬到 0.011760（每用户平均 138 个候选），
但新增候选在排序里抢占热门位置，净增益为零或负：最优加权只换来 ndcg@10 +0.000140、
recall@50 持平，RRF 全面倒退。结论：**线上保持纯热度通道，双塔/ItemCF 不并进 Feed**；
要改变这个结论，需要能让新候选在排序阶段真正胜出的信号，而不是更多候选。

### 冷启动物品导出（`--export-include-cold-items`）

`--export-min-positives` 的反面取舍：训练窗口外的物品（含验证段才出现的）可以用笔记塔
前向出向量，导出后在线上“能被检索到”。默认关闭；打开后追加在词表物品之后，`id_mapping`
行号严格对应。注意冷物品只有全 0 特征 + 未训练的随机 ID embedding，向量质量只保证覆盖、
不保证排序；`--export-min-positives > 0` 与它互斥。

Qilin 实测（10 epoch，其余配置同 `tt-feat10-logq`）：导出 26,860 词表物品 + 556,348 冷物品
= 583,208，不可召回正例从 62.27% 降到 0，但 recall@50 从 0.003327 掉到 0.002161、ndcg@10
从 0.000918 到 0.000886。结论：没有冷启动特征的随机向量会挤掉真实命中，覆盖率不等于质量，
所以这个开关默认关闭，只有在冷物品能拿到内容特征时才值得打开。

### 复现曝光感知对比实验（Qilin recommendation_train）

```bash
CSV=<DATASETS_DIR>/Qilin/normalized/recommendation-v1/interactions.csv
# 1) 旧基线：只正例 + batch 内负例
python scripts/train_two_tower.py --interactions $CSV --epochs 2 --batch-size 1024 \
  --output-dir work/tt-baseline
# 2) 曝光感知：all 词表 + 裁到 >=5 次曝光 + mixed 负例 + IPS
python scripts/train_two_tower.py --interactions $CSV --epochs 2 --batch-size 1024 \
  --item-vocab all --min-item-exposures 5 --negative-mode mixed \
  --negatives-per-positive 2 --debias ips --skip-baseline-tables \
  --output-dir work/tt-deep
# 3) IPS 消融：其余相同，只把 --debias 改成 none
# 4) 对齐比较（必须用公共验证行）
python scripts/compare_slate_metrics.py --interactions $CSV \
  --bundle baseline=work/tt-baseline --bundle deep=work/tt-deep \
  --k 10 --output work/slate-compare.json
```
本轮五次配置与全部 caveat 见
[`verification/qilin-exposure-recall-2026-12-05.json`](verification/qilin-exposure-recall-2026-12-05.json)。
注意：这些数字是**旧特征口径**（32 维只填前 4 维、计数线性归一）下的结果；特征契约在
[`scripts/two_tower_features.py`](scripts/two_tower_features.py) 重做后不可逐位复现，历史
数字只作为对照基线保留。

### 双塔特征契约（`scripts/two_tower_features.py`）

Qilin 的 `category_id`/`author_id`/`device_id` 三列全为空，双塔只能从曝光事实取值。
特征口径集中在一个模块里，训练与排查共用同一份公式：

- 计数（曝光、去重用户、请求数、交互数）一律 `log1p(x)/log1p(N)` 归一。旧实现用
  `x/10000`，中位物品曝光只有 8 次，折算后 0.0008，等于常量，塔只能靠随机初始化的
  id embedding 记忆训练正例。
- 六标签转化率做贝叶斯平滑（默认 10 条虚拟曝光），避免「1 次曝光 1 次点击」被当成
  100% CTR。
- 点击率按位置偏差模型的倒数检视概率做 IPS 纠偏，深位曝光不再因为「排得靠后」被低估。
- 新鲜度 `exp(-age/7d)`、生命周期、平均曝光位置、停留时长；用户侧另有 4 小时粒度的
  时段偏好、周末占比、活跃天数与每请求曝光数。
- 维度契约仍是用户 32 / 笔记 32，未用满的维度留给后续内容与社交特征，接入时同步
  `USER_FEATURE_DIM`/`NOTE_FEATURE_DIM` 即可。

训练目标侧还有两条与特征配套的修正：

- `--logq-correction`：按训练窗口曝光频率做 sampled softmax 纠偏（logit 减 `log q`），
  抵消 batch 内高频物品被反复当负例的过度惩罚；`--logq-alpha` 控制平滑强度。
- batch 内同一用户的其他正例不再当负例（`mask_cross_user_positives`）。Qilin 平均每
  用户 13 条正例，一批里撞上多条是常态，不屏蔽会教模型把用户自己喜欢的东西推开。

导出侧 `--export-min-positives N` 可以只导出训练窗口内正反馈至少 N 次的物品；默认 0
不过滤。注意这会把「被剔除物品」从线上候选里彻底删除，评估侧必须按不可召回计 miss，
不能用裁剪候选抬高指标。

### 复现融合模式对比实验（几何 vs X 线性）

`RankingService` 支持 `geometric` 与 `linear` 两种六目标融合。线性模式的权重来自
X 公开推荐算法 `xai-org/x-algorithm` 的 `home-mixer/params/param.rs`（click=0.274、
favorite=0.708、retweet=1.0、reply=5.0、share=2.118、dwell=0.05），负反馈头缺省为 0。
切换默认模式前必须先在真实曝光上比较，而不是凭公式直觉：

```bash
CSV=<DATASETS_DIR>/Qilin/normalized/recommendation-v1/interactions.csv
python scripts/fusion_experiment.py --interactions $CSV \
  --max-train-rows 120000 --max-val-rows 40000 --epochs 2 \
  --seeds 42,7,2026 \
  --output verification/qilin-fusion-2026-12-05.json
```

口径：按 `request_id` 互斥切分（同一请求不会跨训练/验证）、特征统计只用训练段、
两种模式共享同一个 DCN-V2 六目标模型的输出，只改融合公式；逐 seed 训练后报告
CTR / like / collect / dwell / comment / share / 分级相关度的 NDCG@10 均值±标准差。

Qilin 3 seed 结果：`linear` 相对 `geometric` 的 NDCG@10 在所有目标上一致变差
（ctr −0.0221±0.0165、comment −0.0263±0.0095、分级相关度 −0.0221±0.0155）；
绝对值为 geometric 0.5398 / linear 0.5177 / ctr-only 0.5094（分级相关度）。
因此**默认仍为 `geometric`**；`linear` 保留为 `ranking.fusionMode` 的可配置实验模式。
这说明「X 在用线性融合」不等于「线性融合在本项目数据上更好」，切换必须有本项目的证据。
结果与 caveat 写入 [`verification/qilin-fusion-2026-12-05.json`](verification/qilin-fusion-2026-12-05.json)。

### 5. 启动推理服务
```bash
MODEL_DIR=./models uvicorn serving.app:app --host 0.0.0.0 --port 8000
```
接口：
- `GET /health` 健康检查，返回模型加载状态和维度
- `POST /v1/predict/coarse` 粗排打分，输入50维特征，返回点击分数
- `POST /v1/predict/fine` 精排打分，输入500维特征，返回6个任务的分数
- `POST /v1/calibrate` 固定系数的演示变换；当前没有拟合校准器，不能当成真实CTR概率

## 端到端训练流水线（Actions）

`.github/workflows/ml-e2e.yml` 是模型训练的权威执行位置，本地不产出任何模型：

1. `pipeline_fixture.py` 生成确定性行为流（兴趣类目、标签重合、时效与类目 CTR 决定点击概率）；
2. `pit_join.py` 按事件时间回放，构造严格 before-t 的 50 维样本；
3. `train_xgboost.py` / `train_svd.py` / `train_two_tower.py` / `train_dcnv2.py` 训练四个模型；
4. 断言四份制品包的 `feature_schema` / `artifact_metadata` / 维度 / 标签顺序 / embedding 形状；
5. `build_itemcf.py` 产出离线相似表并通过覆盖率门禁；
6. `monitor_drift.py` 输出 PSI 与标签漂移报告；
7. `shadow_canary.py` 生成 shadow 评估 evidence（hold 属预期，产物照常上传）；
8. 构建 CPU Serving 镜像并用 `tests/acceptance/ml-serving/verify_serving.py` 做 coarse/fine 黑盒验收。

合成 fixture 只用于验证链路可执行，`fixture_manifest.json` 中的 `notice` 与
`data_source=pipeline_fixture` 明确禁止把它当作效果证据。

## 推荐侧离线作业

```bash
# ItemCF 相似表：时间衰减共现 + 余弦归一 + top-K，可同时发布到 Redis 供在线召回查表
python scripts/build_itemcf.py --interactions interactions.csv --out itemcf_similarity.json \
  --top-k 50 --redis-url redis://127.0.0.1:6379/0

# 特征与标签漂移：PSI + 缺失率 + 六目标正例率，fail 时可作为发布门禁
python scripts/monitor_drift.py --baseline pit_baseline.jsonl --current pit_samples.jsonl \
  --out drift_report.json --fail-on-drift

# 语义召回索引：字符 n-gram TF-IDF + SVD 到 128 维，写 pgvector 并导出清单
python scripts/build_semantic_index.py --items notes.csv --interactions interactions.csv \
  --dsn "$DATABASE_URL" --min-coverage 0.95 --output-dir artifacts/semantic

# A/B 曝光归因：SRM 卡方校验 + 两比例 z 检验，分流异常时非零退出
python scripts/ab_analysis.py --input exposures.jsonl --metric label_ctr \
  --baseline control --expected-share feed-ranker-v2:control=0.5 \
  --expected-share feed-ranker-v2:treatment=0.5 --fail-on-srm --output ab_report.json
```

后端 `ItemCFRecall` 优先读 `rec:itemcf:sim:{noteId}`，表为空或读取失败时回退
PostgreSQL 在线共现，因此离线作业未跑或 TTL 过期时召回不会中断。

`build_semantic_index.py` 写入的向量模型名固定为 `sem-ngram-v1`，与后端
`SemanticRecall` 的常量一致；换 n-gram 区间、维度或算法时必须同时提升
`model_version`，否则在线会混用两个空间的向量。字符 n-gram 不依赖预训练模型，
因此可在完全离线环境复现，但语义质量弱于 Sentence-BERT，属于可运行的基线。

`ab_analysis.py` 只用标准库实现卡方/正态尾概率，输入是曝光级事实行（必须带
`experiment`/`variant`/`user_id` 与六目标标签列之一）。声明配比通过
`--expected-share` 传入后才会做 SRM；只报数字不给结论，以避免小样本噪声被当成结论。

`canary_rollback.py` 负责晋级之后的止损：读按桶聚合的曝光/CTR/停留/点赞率快照，
样本不足输出 `hold`，CTR 相对下降超阈值且单侧 z 检验显著、或停留/点赞率超阈值输出
`rollback`，`candidate` 更好时只输出 `keep`（绝不自动晋级）。`--apply` 才把 Redis
实验 Hash 的 `traffic` 置 0 并写 `rec:ab:rollback_log` 审计；`traffic=0` 与后端
`assignVariant` 的对照组分流语义完全等价，因此回滚即时生效且可恢复。默认 dry-run，
退出码 3 表示「判定需回滚」，便于调度器区分。

## 本地 MLOps 闭环

独立的 MLflow 3.14 + PostgreSQL + MinIO 栈位于
`infra/mlops/`，不会复用或迁移应用数据库。启动、真实 MovieLens manifest、
DVC MinIO remote 和模型晋级命令见 `infra/mlops/README.md`。

模型生命周期只使用 Registry aliases：真实数据训练完成后自动更新
`candidate`，且默认 `promotion_eligible=false`。只有显式记录离线指标证据、
Serving 契约证据和审批人后，代码才允许晋级 `champion`。带
`quality.synthetic_smoke_only=true` 的模型只记录实验和制品，
不会注册，也不能获得任何在线 alias。

数据版本由 DVC 管理，`.dvc/config` 只保存 MinIO endpoint 和 bucket；访问密钥
必须通过环境变量或未跟踪的 `.dvc/config.local` 提供。

## 验证流程

改完代码跑这几个命令确认没问题：
```bash
# 1. 所有文件语法检查
python -m compileall -q scripts serving ../tests/python/ml

# 2. 单元测试
python -m pytest ../tests/python/ml -v

# 3. XGBoost冒烟测试
python scripts/train_xgboost.py --smoke-test --output-dir /tmp/test_xgb
```

## 避坑指南
1. **真实训练不用随机切分**。XGBoost/DCN-V2 按时间切分，验证特征统计只拟合 cutoff 前的训练行；这解决验证标签泄漏，但当前训练段内部仍是 cohort 聚合，不等同于逐事件 point-in-time 回放
2. **负采样只采已曝光负样本**。`backend/scripts/build_negative_samples.py` 只使用 `behavior_event` 中真实 `view`；没有随机曝光标记时不会声称无偏
3. **新物料/新用户要用贝叶斯平滑**，不然0曝光CTR是0永远排不上来
4. **smoke 模型仅用于管线验证**，代码会自动标记，不能用于效果报告或线上部署
5. **torch 是可选依赖**，未安装时仍可导入数据工具，但神经网络训练不可用
6. **所有文件不要放C盘**，缓存和虚拟环境都放E盘

## 目录结构
```
ml/
├── scripts/
│   ├── baseline_data.py     # 特征定义、数据预处理、工具函数，所有特征维度在这里
│   ├── dataset_import.py    # 16 个注册适配器；真实验收状态逐项见 DATASETS.md
│   ├── train_xgboost.py     # XGBoost粗排训练
│   ├── train_svd.py         # SVD召回训练
│   ├── train_dcnv2.py       # DCN-V2精排训练
│   ├── train_two_tower.py   # 双塔召回训练
│   ├── faiss_hnsw_baseline.py # 独立离线合成 ANN 基线，不与 Java 在线向量互换
│   └── download_datasets.py # 数据集下载工具
├── serving/
│   └── app.py               # FastAPI推理服务
├── ../tests/python/ml/            # 集中的 ML 单元与契约测试
├── ARTIFACT_CONTRACT.md     # 模型产出契约
├── DATASETS.md              # 数据集说明
└── README.md                # 本文件
```
