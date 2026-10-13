# 模型产物契约

> 版本：`artifact_schema_version = "1.0"`
> 权威实现：`scripts/baseline_data.py`里的常量和`write_metadata()`函数。

训练脚本在输出目录生成符合本契约的产物包，Serving 依据该契约加载并校验模型。字段或语义变化必须升级契约版本并同步消费者。

## 特征维度约定（和Java线上严格对齐）
以下维度属于跨语言接口的一部分，变更时必须同步训练、Serving、Java 和 parity 测试：
- 粗排：**50维**，对应`COARSE_DIM=50`，XGBoost粗排模型用
- 精排：**500维**，对应`FINE_DIM=500`，DCN-V2精排模型用，前50维就是粗排特征原样放
- Embedding：**128维**，对应`EMBEDDING_DIM=128`，SVD和双塔召回用，和pgvector向量维度对齐

多任务标签一共6个，顺序严格是：`["ctr", "like", "collect", "dwell", "comment", "share"]`，模型输出层顺序必须和这个一致，不然返回的分数对应错任务。

## 目录布局
```
models/
├── xgb/                          # XGBoost粗排输出
│   ├── artifact_metadata.json    # 元数据契约
│   ├── coarse_model.json         # XGBoost模型文件，serving直接加载
│   ├── feature_schema.json       # 50维特征定义
│   └── training_interactions.csv
├── svd/                          # SVD召回输出
│   ├── artifact_metadata.json
│   ├── user_embeddings.npy       # (num_users, 128) float32用户向量
│   ├── note_embeddings.npy       # (num_items, 128) float32笔记向量
│   ├── id_mapping.json           # 双向ID映射：user_id_to_idx/note_id_to_idx和反向
│   ├── feature_schema.json
│   └── baseline_tables/
├── dcnv2/                        # DCN-V2精排输出（需要torch）
│   ├── artifact_metadata.json
│   ├── dcnv2_model.onnx          # ONNX模型，onnxruntime加载
│   └── feature_schema.json       # 500维特征定义
└── two_tower/                    # 双塔召回输出（需要torch）
    ├── artifact_metadata.json
    ├── two_tower_model.pth
    ├── user_embeddings.npy
    ├── note_embeddings.npy
    └── id_mapping.json
```

## artifact_metadata.json核心字段
| 字段 | 说明 |
|------|------|
| `model_name` | 模型名：`baseline_xgboost_coarse`/`baseline_svd_retrieval`/`baseline_dcnv2_fine`/`baseline_two_tower_retrieval` |
| `feature_names` | 特征名列表，顺序和模型输入严格一致 |
| `label_names` | 标签名列表，固定6个任务 |
| `metrics` | 评估指标，比如auc_ctr、hit_rate_at_10这些 |
| `quality.synthetic_smoke_only` | true 表示 smoke 测试模型，仅可验证管线，不可用于效果报告 |

## serving加载约定
serving启动时从`MODEL_DIR`环境变量（默认`./models`）找模型：
- 粗排接口`/v1/predict/coarse`加载`$MODEL_DIR/xgb/coarse_model.json`，输入必须是50维
- 精排接口`/v1/predict/fine`加载`$MODEL_DIR/dcnv2/dcnv2_model.onnx`，输入必须是500维
- 启动时会校验模型输入维度、特征名和契约版本；不一致会拒绝加载该模型并记录 ERROR，对应预测接口返回 503

## feature_schema.json
每个模型都带这个文件，记录特征维度和顺序，serving加载的时候会校验：
```json
{
  "feature_dim": 50,
  "feature_names": ["recall_score", "user_id_bucket", "..."],
  "serving_endpoint": "/v1/predict/coarse"
}
```

## smoke产物红线
`--smoke-test` 生成的模型会标记 `synthetic_smoke_only=true`。Registry 拒绝注册或晋级这类制品；它们只验证代码、导出和接口契约，不提供可发布的效果指标。
