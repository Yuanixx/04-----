# 数据集与适配器状态

> 本机文件的日期化状态快照：
> [`docs/03-数据资料/01-本机数据状态.json`](../docs/03-%E6%95%B0%E6%8D%AE%E8%B5%84%E6%96%99/01-%E6%9C%AC%E6%9C%BA%E6%95%B0%E6%8D%AE%E7%8A%B6%E6%80%81.json)。
> 数据任务的日常决策入口见 [`docs/03-数据资料/README.md`](../docs/03-%E6%95%B0%E6%8D%AE%E8%B5%84%E6%96%99/README.md)。
> 项目需求与逐项说明见 [`docs/05-调研资料/04-数据调研/数据集需求.md`](../docs/05-%E8%B0%83%E7%A0%94%E8%B5%84%E6%96%99/04-%E6%95%B0%E6%8D%AE%E8%B0%83%E7%A0%94/%E6%95%B0%E6%8D%AE%E9%9B%86%E9%9C%80%E6%B1%82.md)。

“适配器已注册”“下载器有入口”“本机有文件”“真实导入通过”“许可适合目标用途”是五件不同的事，不能互相替代。`dataset_import.py` 注册了 16 个非 stub 入口，但当前只有少数入口有本机真实文件验收证据。

## 当前可证明的本机状态

| 数据集 | 本机状态 | 适配器证据 | 可以声称的范围 |
|---|---|---|---|
| MovieLens latest-small | 完整 | manifest、规范化、DVC round-trip、真实训练/Serving 已验证 | 研究基线；不代表内容社区六目标质量 |
| KuaiRec 2.0 | 完整 | 独立 cleaner、确定性输出与 DVC round-trip 已验证 | 规范化数据可复现；不等于 backend DB importer 已验收 |
| Qilin | 部分 | recommendation train/test + user_feat 的 nested parquet 适配器实测 | 推荐曝光与六个 multi-hot 标签；缺 search/notes/images，不能称全量 |
| AL-GR-Tiny | 下载不完整 | 当前必需训练文件缺失 | 不可训练 |
| RetailRocket | 部分 | 未接入 | 只能做有限事件探索 |
| PinPoint | 空目录 | 未测试 | 不可声称已下载或可用 |

本机状态、输入 manifest、运行 verification 和候选来源调研分别维护，不能由其中一份文件推导全部结论。边界见 [当前数据状态](../docs/03-%E6%95%B0%E6%8D%AE%E8%B5%84%E6%96%99/README.md)。

## 注册的 16 个解析入口

以下仅表示代码入口存在：

- `movielens/ml-latest-small`、`movielens/ml-100k`
- `hetrec_lastfm/2k`
- `amazon_reviews_2023/rating-only`、`amazon_reviews_2023/all_beauty_jsonl`
- `kuairec/matrix-2.0`、`kuaisar/seq-1.0`、`kuairand/pure-1.0`
- `vk_lsvd/seq-1.0`、`vk_lsvd/up0.001-subset`
- `qilin/xhs-search-rec`
- `microlens/50k`
- `synerise/recsys2025-challenge`
- `algr/tiny`
- `kuairs/i2q`
- `pinpoint/composed_retrieval`

完整真实验收不是 16/16。当前 Qilin recommendation 部分和 MovieLens latest-small 有直接 adapter 证据；其他入口必须在拿到完整原始文件后逐项生成 manifest、质量报告和确定性 hash，不能仅凭函数存在写成可用。

## Qilin 的当前验证边界

本机 `<DATASETS_DIR>\Qilin\raw` 只有 recommendation train/test 与 user_feat。适配器按 `user_idx + detail.note_idx` 展开 nested parquet，在 detail 内读取时间、停留与位置，同一请求内重复 note 合并为一次曝光，并保留：

```text
label_ctr, label_like, label_collect,
label_dwell, label_comment, label_share
```

默认训练输入只取 recommendation train；train + test 仅作审计，不混入默认训练。按当前任务生成的 `<DATASETS_DIR>\Qilin\normalized\sample-100` 是 100 行确定性六目标分层验证切片，`training_performed=false`、`representative=false`。中断的全量目录 `recommendation-v1-INCOMPLETE` 有显式禁止使用标记。

## Canonical interaction schema

固定 9 列：

| 列 | 含义 |
|---|---|
| `user_id`, `note_id` | 匿名用户与物料 ID |
| `event_type` | `view/click/like/collect/comment/share/dwell/buy/cart/listen/implicit` |
| `timestamp` | Unix 秒 |
| `position` | 曝光位置 |
| `dwell_time` | 停留秒数 |
| `category_id`, `author_id`, `device_id` | 可为空字符串的上下文字段 |

曝光级数据可追加 6 个可选 `label_*` 列。六列完整时，DCN-V2 优先使用 multi-hot 标签，保持“一次曝光一行”；旧 9 列事件日志仍兼容。XGBoost 的 CTR 标签只认 `label_ctr` 或明确 `click`，不会再把 like/collect/comment/share 当点击。

## 下载与导入

`scripts/download_datasets.py` 会联网下载，它不是“纯手工说明”。下载成功也不代表许可、完整性和 schema 已验收。建议流程：

1. 在 E 盘保存原始数据并核对来源/许可。
2. 创建 manifest，固定文件路径、大小与 SHA-256。
3. 调用 `import_dataset()` 输出规范数据。
4. 检查质量报告、行数、标签分布与确定性 hash。
5. 仅把通过验收的路径交给训练脚本。

```python
from scripts.dataset_import import import_dataset

result = import_dataset(
    "ml/manifests/qilin-recommendation-local.json",
    output_dir=r"<DATASETS_DIR>\Qilin\normalized\verified-run",
)
print(result.interactions_path)
```

不要把后端 `import_qilin.py` / `import_kuaisar.py` 当成官方 nested 数据导入器；它们现在会显式拒绝未验证布局，避免产生“成功但 0 行”的假结果。
