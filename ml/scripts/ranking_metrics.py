"""曝光级（列表级）排序指标：NDCG@K / Recall@K / 覆盖率。

为什么不是只看 AUC：AUC 只衡量「任意两条样本谁更可能被点」，不看一次请求里
Top-K 的顺序。产品真正消费的是每次请求返回的前几条，因此必须用列表级指标评估。
本模块按「同一用户 + 同一时间戳」把曝光聚成一个请求（Qilin 的 request_timestamp
在同一个请求内一致），在请求内部排序后算指标。

指标口径（写进训练产物，避免跨实验比较时口径漂移）：
- 二值标签时 NDCG 的增益为 1，理想排序由该请求的正例数决定；
- Recall@K = Top-K 命中的正例数 / 该请求全部正例数；
- 只有正例的请求才参与 NDCG/Recall 计算，全负请求计入 ``skipped_groups``；
- 覆盖率 = Top-K 推荐过的不同物品数 / 该数据集的物品总数。
"""

from __future__ import annotations

from typing import Iterable, Sequence

import numpy as np
import pandas as pd

DEFAULT_GROUP_COLUMNS = ("user_id", "timestamp")
DEFAULT_K_VALUES = (5, 10)


def _discount(rank: np.ndarray) -> np.ndarray:
    """返回折扣因子 ``1 / log2(rank + 2)``；rank 从 0 开始。"""
    return 1.0 / np.log2(rank + 2.0)


def ndcg_at_k(labels: Sequence[float], scores: Sequence[float], k: int) -> float:
    """单请求 NDCG@K；labels 为 0/1 或分级增益。

    Args:
        labels: 该请求内每个候选的相关性。
        scores: 与 labels 对齐的模型分数。
        k: 截断位置。

    Returns:
        float: NDCG@K；没有正例时返回 0.0（由调用方决定是否计入均值）。
    """
    label_array = np.asarray(labels, dtype=np.float64)
    score_array = np.asarray(scores, dtype=np.float64)
    if label_array.size == 0 or label_array.size != score_array.size:
        return 0.0
    order = np.argsort(-score_array, kind="stable")
    gains = label_array[order][:k]
    if not np.any(gains > 0):
        return 0.0
    dcg = float((gains * _discount(np.arange(gains.size))).sum())
    ideal = np.sort(label_array)[::-1][:k]
    idcg = float((ideal * _discount(np.arange(ideal.size))).sum())
    return dcg / idcg if idcg > 0 else 0.0


def recall_at_k(labels: Sequence[float], scores: Sequence[float], k: int) -> float:
    """单请求 Recall@K；返回 Top-K 覆盖的正例比例。"""
    label_array = np.asarray(labels, dtype=np.float64)
    score_array = np.asarray(scores, dtype=np.float64)
    positives = float((label_array > 0).sum())
    if positives <= 0 or label_array.size == 0:
        return 0.0
    order = np.argsort(-score_array, kind="stable")[:k]
    hits = float((label_array[order] > 0).sum())
    return hits / positives


def slate_metrics(
    frame: pd.DataFrame,
    *,
    score_column: str,
    label_column: str = "label_ctr",
    group_columns: Iterable[str] = DEFAULT_GROUP_COLUMNS,
    item_column: str = "note_id",
    k_values: Iterable[int] = DEFAULT_K_VALUES,
) -> dict[str, float | int]:
    """对整张曝光表按请求分组计算列表级指标。

    Args:
        frame: 每行一次曝光的表；必须含分组列、分数列与标签列。
        score_column: 模型打分列。
        label_column: 相关性标签列（0/1）。
        group_columns: 请求分组列，默认 (user_id, timestamp)。
        item_column: 物品列，用于覆盖率。
        k_values: 需要计算的 K 列表。

    Returns:
        dict: ``ndcg@{k}`` / ``recall@{k}`` / ``groups`` / ``scored_groups`` /
        ``skipped_groups`` / ``coverage@{max_k}``。

    Raises:
        ValueError: 缺列或空表——宁可失败也不要悄悄返回 0 指标。
    """
    group_columns = tuple(group_columns)
    required = set(group_columns) | {score_column, label_column, item_column}
    missing = sorted(required - set(frame.columns))
    if missing:
        raise ValueError(f"缺少计算列表指标所需的列: {missing}")
    if len(frame) == 0:
        raise ValueError("曝光表为空，无法计算列表指标")

    column_names = list(group_columns)
    work = frame.loc[:, column_names + [score_column, label_column, item_column]].copy()
    work[label_column] = (work[label_column].to_numpy(dtype=np.float64) > 0).astype(np.float64)
    # 组内按分数降序，stable 保证同分时保持原始曝光顺序，避免指标抖动。
    work = work.sort_values(column_names + [score_column], ascending=[True] * len(column_names) + [False], kind="stable")
    rank = work.groupby(column_names, sort=False).cumcount().to_numpy()
    labels = work[label_column].to_numpy(dtype=np.float64)
    grouped = work.groupby(column_names, sort=False)

    positives = grouped[label_column].sum()
    scored_mask = positives > 0
    result: dict[str, float | int] = {
        "groups": int(len(positives)),
        "scored_groups": int(scored_mask.sum()),
        "skipped_groups": int((~scored_mask).sum()),
    }
    if result["scored_groups"] == 0:
        raise ValueError("所有请求都没有正例，列表指标无定义")

    max_k = max(int(k) for k in k_values)
    coverage_items = work.loc[rank < max_k, item_column]
    total_items = int(work[item_column].nunique())
    result[f"coverage@{max_k}"] = (
        float(coverage_items.nunique()) / total_items if total_items else 0.0
    )

    discounts = _discount(rank)
    # 每个请求的理想 DCG：正例数 p 决定前 min(p, k) 位是增益 1。
    for k in sorted(int(value) for value in k_values):
        in_top_k = rank < k
        hits = pd.Series(labels * in_top_k, index=work.index)
        dcg = pd.Series(labels * in_top_k * discounts, index=work.index)
        hits_by_group = hits.groupby([work[column] for column in column_names], sort=False).sum()
        dcg_by_group = dcg.groupby([work[column] for column in column_names], sort=False).sum()
        ideal_slots = np.minimum(positives.to_numpy(), k)
        ideal_discounts = _discount(np.arange(k))[: k]
        idcg = np.array(
            [ideal_discounts[: int(slots)].sum() for slots in ideal_slots],
            dtype=np.float64,
        )
        ndcg = np.divide(
            dcg_by_group.to_numpy(),
            idcg,
            out=np.zeros_like(idcg),
            where=idcg > 0,
        )
        recall = np.divide(
            hits_by_group.to_numpy(),
            positives.to_numpy(),
            out=np.zeros(len(positives)),
            where=positives.to_numpy() > 0,
        )
        mask = scored_mask.to_numpy()
        result[f"ndcg@{k}"] = float(ndcg[mask].mean())
        result[f"recall@{k}"] = float(recall[mask].mean())
    return result
