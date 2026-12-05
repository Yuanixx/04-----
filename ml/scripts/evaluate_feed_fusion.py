#!/usr/bin/env python3
"""Feed 多路召回融合的离线评估：单通道弱，合进 Feed 后是否仍有贡献。

为什么需要它：``evaluate_recall.py`` 与 ``evaluate_itemcf.py`` 已分别量出热度基线、
双塔、ItemCF 的单通道指标（热度 ndcg@10 0.005142 / recall@50 0.008533、双塔
0.001661 / 0.004365、ItemCF 0.000494 / 0.001138）。但线上 Feed 是「多路召回 → 去重
→ 融合」，弱通道单独输不代表并进热度池后没有增益：它可能补上了热度池没有的候选
（覆盖增益），也可能只是把热门项重新排了一遍（无增益）。不上融合实验就无法区分
这两种情形，只能靠线上 A/B 碰运气。

口径（与 ``evaluate_recall.py`` 完全一致，指标才可比）：

1. 切分、已见剔除、分母全部复用 ``build_eval_sets``：时间切分、训练段正反馈构成
   ``train_seen``、验证段正反馈为 truth；不可召回正例（``truth_unindexable``）按
   miss 计入分母，``ndcg_at_k`` 的 ``ideal_len`` 取 ``min(len(truth)+unindexable, k)``；
2. 候选全集 = 三通道物品词表的并集（热度/双塔的词表是训练段物品与 bundle 物品的
   并集，ItemCF 直接是训练段物品），所以「不可召回」只统计三个通道都取不到的正例，
   不会因为某一通道词表小就把它取不到的正例算成全局不可召回；
3. 每用户三路候选各取 top-50 并剔除训练已见：hot = 训练段正反馈计数；vector =
   双塔余弦（bundle 已 L2 归一化，打分即余弦）；itemcf = 训练段正反馈物品作种子，
   种子 top-50 邻居分数求和（公式全部来自 ``build_itemcf.build_similarity``，不复制）；
4. 融合只在这三路候选的并集里排序，三种方式：
   a. RRF：``score = Σ 1/(rrf_k + rank_c)``，rank 从 1 开始；
   b. 归一化加权：各通道分数除以「该用户该通道最大值」后加权，hot 权重固定 1.0，
      vector / itemcf 在 0.1/0.3/0.5/1.0 上交叉扫描；权重全 0 即纯热度对照组；
   c. 纯并集去重后按热度排序：只增加候选、不改变排序，用来把「覆盖增益」从
      「排序增益」里剥离出来；
5. 报告 ndcg@10 / recall@50 及其相对纯热度的差值，并给出并集候选池对留出正例的
   覆盖率（即融合排序的理论上限），以及各通道单独的候选池覆盖率。

运行示例::

    python ml/scripts/evaluate_feed_fusion.py \\
        --bundle /tmp/models/tt-feat40-logq \\
        --interactions interactions.csv \\
        --output ml/verification/qilin-feed-fusion-2026-12-05.json
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

import numpy as np  # noqa: E402

from scripts.baseline_data import (  # noqa: E402
    DEFAULT_VAL_RATIO,
    positive_mask,
    time_based_split,
)
from scripts.build_itemcf import (  # noqa: E402
    DEFAULT_HALF_LIFE_HOURS,
    DEFAULT_MIN_COOCCUR,
    DEFAULT_SEQUENCE_WINDOW,
)
from scripts.evaluate_itemcf import (  # noqa: E402
    DEFAULT_TOP_NEIGHBORS,
    build_neighbor_table,
    load_frame,
    training_positive_records,
)
from scripts.evaluate_recall import (  # noqa: E402
    build_eval_sets,
    load_bundle_vectors,
    ndcg_at_k,
    recall_at_k,
)

REPORT_SCHEMA_VERSION = "feed-fusion-eval-v1"
DEFAULT_KS = (10, 20, 50)
# 三路候选各自截断长度：与线上召回通道的单路上限一致，保证对照公平。
DEFAULT_CHANNEL_TOP_K = 50
# RRF 的平滑常数，取文献常用的 60；太小时头部名次差异会被放大成压倒性优势。
RRF_K = 60
# 归一化加权的扫描点；hot 权重固定 1.0，所以这组值同时也是「vector/itemcf 相对热度
# 的信任度」。0.0 不在扫描表里，由 hot_only 对照组单独给出。
WEIGHT_GRID = (0.1, 0.3, 0.5, 1.0)
HOT_CHANNEL = "hot"
VECTOR_CHANNEL = "vector"
ITEMCF_CHANNEL = "itemcf"
# 双塔打分按批做矩阵乘：一次 4464×26860 的稠密矩阵约 0.9 GB，必须分块。
DEFAULT_BATCH_SIZE = 256


def top_k_with_scores(
    scores: Mapping[int, float],
    *,
    seen: set[int],
    top_k: int,
) -> dict[int, float]:
    """按分数降序（同分按物品下标升序）取 Top-K，跳过训练已见物品。

    返回值保持排名顺序，因此既能当候选列表用，也能直接当 RRF 的 rank 来源。
    """
    if top_k <= 0:
        return {}
    picked: dict[int, float] = {}
    for position, value in sorted(scores.items(), key=lambda item: (-item[1], item[0])):
        if position in seen:
            continue
        picked[int(position)] = float(value)
        if len(picked) >= top_k:
            break
    return picked


def hot_top_k(
    item_counts: np.ndarray,
    order: Sequence[int],
    *,
    seen: set[int],
    top_k: int,
) -> dict[int, float]:
    """沿预计算的热度全局顺序取 Top-K，跳过已见物品。

    全量评分数组是 ``len(item_counts)``（48 万级），逐用户排序会退化成 2000 亿次
    比较；沿全局顺序只走到「已见 + top_k」个位置就停，代价与用户已见物品数同阶。
    """
    picked: dict[int, float] = {}
    for position in order:
        index = int(position)
        if index in seen:
            continue
        picked[index] = float(item_counts[index])
        if len(picked) >= top_k:
            break
    return picked


def vector_top_k(
    scores: np.ndarray,
    *,
    columns: np.ndarray,
    excluded_columns: Sequence[int] = (),
    top_k: int = DEFAULT_CHANNEL_TOP_K,
) -> dict[int, float]:
    """在双塔打分行的前 Top-K 上取候选；``columns[i]`` 是第 i 列对应的并集下标。

    已见物品的列先置 ``-inf`` 再排序——就地覆盖传入的行，该行只是本次矩阵乘的
    临时结果、不跨用户复用。同分按并集下标升序，保证跨运行可复现。
    """
    if top_k <= 0 or scores.size == 0:
        return {}
    if len(excluded_columns) > 0:
        scores[
            np.asarray(
                sorted({int(column) for column in excluded_columns}), dtype=np.int64
            )
        ] = -np.inf
    limit = min(int(top_k), int(scores.size))
    top = np.argpartition(-scores, limit - 1)[:limit]
    ordered = top[np.lexsort((columns[top], -scores[top]))]
    return {
        int(columns[index]): float(scores[index])
        for index in ordered
        if np.isfinite(scores[index])
    }


def normalize_scores(scores: Mapping[int, float]) -> dict[int, float]:
    """通道内按最大值归一；最大值不为正时原样返回。

    双塔余弦可能整段为负，除以负数会把排序整体翻转；此时不做缩放，权重仍然生效。
    """
    if not scores:
        return {}
    peak = max(float(value) for value in scores.values())
    if peak <= 0.0:
        return {int(item): float(value) for item, value in scores.items()}
    return {int(item): float(value) / peak for item, value in scores.items()}


def fuse_rrf(
    channel_scores: Mapping[str, Mapping[int, float]],
    *,
    rrf_k: int = RRF_K,
) -> list[int]:
    """Reciprocal Rank Fusion：``score = Σ 1/(rrf_k + rank_c)``，同分按物品下标升序。

    RRF 只看名次不看分数，天然免疫各通道分数尺度差异（热度是计数、余弦是 [-1,1]、
    ItemCF 是相似度和），代价是无法表达「某通道分数特别可信」。
    通道按名字排序累加，保证浮点求和顺序确定。
    """
    if rrf_k < 0:
        raise ValueError("rrf_k 必须非负")
    totals: dict[int, float] = defaultdict(float)
    for name in sorted(channel_scores):
        for rank, item in enumerate(channel_scores[name], start=1):
            totals[int(item)] += 1.0 / (rrf_k + rank)
    return sorted(totals, key=lambda item: (-totals[item], item))


def fuse_weighted(
    channel_scores: Mapping[str, Mapping[int, float]],
    weights: Mapping[str, float],
) -> list[int]:
    """归一化加权融合；权重为 0 或缺失的通道整个不参与（其候选也进不了池）。

    每个通道先除以该用户该通道的最大值，再乘权重求和——不归一化的话热度计数（几百）
    会把余弦（≤1）整体压成噪声，权重扫描就失去意义。
    """
    totals: dict[int, float] = defaultdict(float)
    for name in sorted(channel_scores):
        weight = float(weights.get(name, 0.0))
        if weight <= 0.0:
            continue
        for item, value in normalize_scores(channel_scores[name]).items():
            totals[item] += weight * value
    return sorted(totals, key=lambda item: (-totals[item], item))


def fuse_union_hot_order(
    channel_scores: Mapping[str, Mapping[int, float]],
    *,
    hot_channel: str = HOT_CHANNEL,
) -> list[int]:
    """并集去重后仍按热度排序（对照组）：只增加候选，不改变排序。

    与纯热度相比，任何指标变化都只能来自「池子里多了正确答案」这一件事，
    因此它是把覆盖增益从排序增益里剥离出来的基准。
    """
    hot_scores = channel_scores.get(hot_channel, {})
    pool = {int(item) for values in channel_scores.values() for item in values}
    return sorted(pool, key=lambda item: (-float(hot_scores.get(item, 0.0)), item))


def score_block(
    rankings: Sequence[Sequence[int]],
    *,
    users: Sequence[int],
    eval_truth: Mapping[int, set[int]],
    truth_unindexable: Mapping[int, int],
    ks: Sequence[int],
) -> dict[str, float]:
    """在一批排序上算 Recall@K / NDCG@K，分母口径与 ``evaluate_recall`` 一致。

    ``truth_unindexable`` 是三个通道都取不到的留出正例数，按 miss 计入分母。
    """
    block: dict[str, float] = {}
    for k in ks:
        recalls = []
        ndcgs = []
        for user, ranking in zip(users, rankings):
            truth = eval_truth[int(user)]
            unindexable = int(truth_unindexable.get(int(user), 0))
            recalls.append(
                recall_at_k(ranking[:k], truth, unindexable=unindexable)
            )
            ndcgs.append(
                ndcg_at_k(
                    ranking[:k],
                    truth,
                    ideal_len=min(len(truth) + unindexable, k),
                )
            )
        block[f"recall@{k}"] = round(float(np.mean(recalls)), 6) if recalls else 0.0
        block[f"ndcg@{k}"] = round(float(np.mean(ndcgs)), 6) if ndcgs else 0.0
    return block


def _weight_label(weights: Mapping[str, float]) -> str:
    """加权配置的名字：把扫描点写进键里，报告不用再翻参数才能还原。"""
    return "weighted(hot={hot:.1f},vector={vector:.1f},itemcf={itemcf:.1f})".format(
        hot=float(weights.get(HOT_CHANNEL, 1.0)),
        vector=float(weights.get(VECTOR_CHANNEL, 0.0)),
        itemcf=float(weights.get(ITEMCF_CHANNEL, 0.0)),
    )


def evaluate_feed_fusion(
    *,
    bundle_dir: Path,
    interactions_path: Path,
    val_ratio: float = DEFAULT_VAL_RATIO,
    ks: Sequence[int] = DEFAULT_KS,
    channel_top_k: int = DEFAULT_CHANNEL_TOP_K,
    top_neighbors: int = DEFAULT_TOP_NEIGHBORS,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_cooccur: int = DEFAULT_MIN_COOCCUR,
    sequence_window: int = DEFAULT_SEQUENCE_WINDOW,
    weight_grid: Sequence[float] = WEIGHT_GRID,
    rrf_k: int = RRF_K,
    batch_size: int = DEFAULT_BATCH_SIZE,
) -> dict[str, Any]:
    """生成三路候选、跑多种融合并返回完整报告。

    Raises:
        ValueError: 留出正例为空（没有可评估用户）。
    """
    ks = tuple(sorted({int(k) for k in ks}))
    if channel_top_k <= 0:
        raise ValueError("channel_top_k 必须为正整数")

    frame = load_frame(interactions_path)
    mask = positive_mask(frame)
    train_idx, val_idx = time_based_split(frame, val_ratio=val_ratio)
    train_frame = frame.iloc[train_idx]
    itemcf_note_ids = sorted({int(value) for value in train_frame["note_id"]})
    train_user_ids = sorted({int(value) for value in train_frame["user_id"]})

    bundle_user_ids, user_vectors, bundle_note_ids, note_vectors = load_bundle_vectors(
        bundle_dir, allow_zero_ids=True
    )

    # 候选全集取三通道物品词表的并集：线上三个通道面对同一个目录，没有理由让
    # 双塔的词表（训练曝光 ≥5 的 2.7 万物品）限制 ItemCF 的召回范围，反之亦然。
    universe = sorted(set(bundle_note_ids) | set(itemcf_note_ids))
    note_position = {note_id: position for position, note_id in enumerate(universe)}
    user_ids = sorted(set(bundle_user_ids) | set(train_user_ids))

    records = training_positive_records(frame, train_idx, mask)
    table, similarity_result = build_neighbor_table(
        records,
        top_neighbors=top_neighbors,
        half_life_hours=half_life_hours,
        min_cooccur=min_cooccur,
        sequence_window=sequence_window,
    )
    neighbors: dict[int, list[tuple[int, float]]] = {}
    for note, pairs in table.items():
        position = note_position.get(int(note))
        if position is None:
            continue
        neighbors[position] = [
            (note_position[int(other)], score)
            for other, score in pairs
            if int(other) in note_position
        ]
    del table, similarity_result

    sets = build_eval_sets(
        interactions_path,
        user_ids=user_ids,
        note_ids=universe,
        val_ratio=val_ratio,
    )
    eval_truth: Mapping[int, set[int]] = sets["eval_truth"]
    if not eval_truth:
        raise ValueError("验证段没有任何可评估的用户（留出正样本为空）")
    truth_unindexable: Mapping[int, int] = sets["truth_unindexable"]
    train_seen: Mapping[int, set[int]] = sets["train_seen"]
    item_counts: np.ndarray = sets["item_counts"]
    user_index: Mapping[int, int] = sets["users"]

    evaluated_users = sorted(
        int(user) for user in eval_truth if int(user) in user_index
    )
    order = sorted(
        range(len(universe)),
        key=lambda position: (-float(item_counts[position]), position),
    )

    # 双塔只覆盖 bundle 物品：把 bundle 列映射回并集下标，其余物品该通道取不到。
    bundle_columns = np.asarray(
        [note_position[int(note_id)] for note_id in bundle_note_ids], dtype=np.int64
    )
    column_of_position = np.full(len(universe), -1, dtype=np.int64)
    column_of_position[bundle_columns] = np.arange(len(bundle_columns), dtype=np.int64)
    vector_row = {
        int(user_id): row for row, user_id in enumerate(bundle_user_ids)
    }

    hot_channels: dict[int, dict[int, float]] = {}
    vector_channels: dict[int, dict[int, float]] = {}
    itemcf_channels: dict[int, dict[int, float]] = {}
    cold_users = 0

    vector_users = [user for user in evaluated_users if user in vector_row]
    for start in range(0, len(vector_users), max(int(batch_size), 1)):
        chunk = vector_users[start : start + max(int(batch_size), 1)]
        rows = np.asarray([vector_row[user] for user in chunk], dtype=np.int64)
        # 每次矩阵乘只算 batch_size × 2.7 万，峰值内存与用户总数无关。
        sims = user_vectors[rows] @ note_vectors.T
        for offset, user in enumerate(chunk):
            seen = train_seen.get(user, set())
            excluded = [
                int(column_of_position[position])
                for position in sorted(seen)
                if column_of_position[position] >= 0
            ]
            vector_channels[user] = vector_top_k(
                sims[offset],
                columns=bundle_columns,
                excluded_columns=excluded,
                top_k=channel_top_k,
            )

    for user in evaluated_users:
        seen = train_seen.get(user, set())
        hot_channels[user] = hot_top_k(
            item_counts, order, seen=seen, top_k=channel_top_k
        )
        vector_channels.setdefault(user, {})
        seeds = [position for position in sorted(seen) if position in neighbors]
        if not seeds:
            # 没有可扩散种子的冷用户：ItemCF 空手，但热度/双塔仍然可用，不剔除该用户。
            cold_users += 1
            itemcf_channels[user] = {}
            continue
        scores: dict[int, float] = defaultdict(float)
        for seed in seeds:
            for position, score in neighbors[seed]:
                scores[position] += score
        itemcf_channels[user] = top_k_with_scores(
            scores, seen=seen, top_k=channel_top_k
        )

    def channels_of(user: int) -> dict[str, dict[int, float]]:
        return {
            HOT_CHANNEL: hot_channels[user],
            VECTOR_CHANNEL: vector_channels[user],
            ITEMCF_CHANNEL: itemcf_channels[user],
        }

    # 覆盖统计：某通道 50 个候选里含多少留出正例，就是该通道排序再好也越不过的上限。
    positive_denominator = sum(
        len(eval_truth[user]) + int(truth_unindexable.get(user, 0))
        for user in evaluated_users
    )
    retrievable_truth = sum(len(eval_truth[user]) for user in evaluated_users)
    pool_names = (HOT_CHANNEL, VECTOR_CHANNEL, ITEMCF_CHANNEL, "union")
    pool_sizes: dict[str, int] = {name: 0 for name in pool_names}
    pool_hits: dict[str, int] = {name: 0 for name in pool_names}
    # recall@K 是「每用户比值再平均」，覆盖上限也必须同口径平均，否则拿池级合并比值
    # 去当上限会和指标对不上（用户分母差异越大偏差越大）。
    per_user_coverage: dict[str, list[float]] = {name: [] for name in pool_names}
    for user in evaluated_users:
        channel_map = channels_of(user)
        truth = eval_truth[user]
        denominator = len(truth) + int(truth_unindexable.get(user, 0))
        coverage_of_pool: dict[str, set[int]] = {
            name: set(values) for name, values in channel_map.items()
        }
        coverage_of_pool["union"] = {
            item for values in channel_map.values() for item in values
        }
        for name, pool in coverage_of_pool.items():
            hits = len(pool & truth)
            pool_sizes[name] += len(pool)
            pool_hits[name] += hits
            if denominator > 0:
                per_user_coverage[name].append(hits / float(denominator))

    def coverage(name: str) -> float:
        if positive_denominator <= 0:
            return 0.0
        return round(pool_hits[name] / float(positive_denominator), 6)

    def mean_user_coverage(name: str) -> float:
        values = per_user_coverage[name]
        if not values:
            return 0.0
        return round(float(np.mean(values)), 6)

    def hit_share(name: str) -> float:
        if retrievable_truth <= 0:
            return 0.0
        return round(pool_hits[name] / float(retrievable_truth), 6)

    # 融合配置：纯热度对照 + 并集热度排序 + RRF + 加权网格。
    no_extra = {HOT_CHANNEL: 1.0, VECTOR_CHANNEL: 0.0, ITEMCF_CHANNEL: 0.0}
    configs: list[tuple[str, str, dict[str, float]]] = [
        ("hot_only", "reference", dict(no_extra)),
        ("union_hot_order", "control", dict(no_extra)),
        (
            f"rrf(k={rrf_k})",
            "rrf",
            {HOT_CHANNEL: 1.0, VECTOR_CHANNEL: 1.0, ITEMCF_CHANNEL: 1.0},
        ),
    ]
    for weight_vector in weight_grid:
        for weight_itemcf in weight_grid:
            weights = {
                HOT_CHANNEL: 1.0,
                VECTOR_CHANNEL: float(weight_vector),
                ITEMCF_CHANNEL: float(weight_itemcf),
            }
            configs.append((_weight_label(weights), "weighted", weights))

    fusion: dict[str, dict[str, Any]] = {}
    for name, kind, weights in configs:
        rankings: list[list[int]] = []
        for user in evaluated_users:
            channel_map = channels_of(user)
            if kind == "reference":
                rankings.append(list(channel_map[HOT_CHANNEL]))
            elif kind == "control":
                rankings.append(
                    fuse_union_hot_order(channel_map, hot_channel=HOT_CHANNEL)
                )
            elif kind == "rrf":
                rankings.append(fuse_rrf(channel_map, rrf_k=rrf_k))
            else:
                rankings.append(fuse_weighted(channel_map, weights))
        block = score_block(
            rankings,
            users=evaluated_users,
            eval_truth=eval_truth,
            truth_unindexable=truth_unindexable,
            ks=ks,
        )
        fusion[name] = {
            "kind": kind,
            "weights": {key: round(float(value), 4) for key, value in weights.items()},
            "metrics": block,
        }

    reference = fusion["hot_only"]["metrics"]
    for name, block in fusion.items():
        metrics = block["metrics"]
        block["delta_vs_hot"] = {
            key: round(float(metrics[key]) - float(reference[key]), 6)
            for key in metrics
        }

    report: dict[str, Any] = {
        "schema": REPORT_SCHEMA_VERSION,
        "bundle": str(bundle_dir),
        "dataset": {
            "path": str(interactions_path),
            "rows": int(len(frame)),
            "users": int(frame["user_id"].nunique()),
            "items_full_catalog": int(frame["note_id"].nunique()),
            "positive_rows": int(mask.sum()),
        },
        "split": {
            "val_ratio": val_ratio,
            "train_rows": int(len(train_idx)),
            "validation_rows": int(len(val_idx)),
            "positive_train_rows": int(mask[train_idx].sum()),
            "positive_validation_rows": int(sets["positive_validation_rows"]),
            "note": "time_based_split 严格时间边界，训练段 max(timestamp) < 验证段 min(timestamp)",
        },
        "protocol": {
            "universe": (
                "三通道物品词表并集：训练段 note_id "
                f"{len(itemcf_note_ids)} 个 ∪ bundle note_id {len(bundle_note_ids)} 个 "
                f"= {len(universe)} 个"
            ),
            "items_universe": len(universe),
            "items_bundle": len(bundle_note_ids),
            "items_itemcf_vocab": len(itemcf_note_ids),
            "users_in_bundle": len(bundle_user_ids),
            "users_evaluated": len(evaluated_users),
            "cold_itemcf_users": cold_users,
            "channel_top_k": channel_top_k,
            "mean_truth_per_user": round(
                positive_denominator / float(len(evaluated_users)), 4
            ),
            "mean_retrievable_truth_per_user": round(
                retrievable_truth / float(len(evaluated_users)), 4
            ),
            "unindexable_positive_rows": int(sets["unindexable_positive_rows"]),
            "unindexable_positive_ratio": (
                round(
                    int(sets["unindexable_positive_rows"])
                    / float(sets["positive_validation_rows"]),
                    6,
                )
                if sets["positive_validation_rows"]
                else 0.0
            ),
            "recall_ceiling": (
                round(
                    1.0
                    - int(sets["unindexable_positive_rows"])
                    / float(sets["positive_validation_rows"]),
                    6,
                )
                if sets["positive_validation_rows"]
                else 0.0
            ),
        },
        "candidates": {
            "mean_pool_size": {
                name: round(pool_sizes[name] / float(len(evaluated_users)), 4)
                for name in pool_names
            },
            "coverage_of_positive_denominator": {
                name: coverage(name) for name in pool_names
            },
            "coverage_of_retrievable_truth": {
                name: hit_share(name) for name in pool_names
            },
            "mean_user_coverage": {
                name: mean_user_coverage(name) for name in pool_names
            },
            "note": (
                "coverage_of_positive_denominator = 候选池命中的留出正例 / "
                "(可召回正例 + 不可召回正例)，即该池在任何排序下的 Recall 上限；"
                "coverage_of_retrievable_truth 只除以可召回正例，用于看池子本身的覆盖；"
                "mean_user_coverage 是「每用户命中比例再平均」，与 recall@K 同口径，"
                "可直接拿来当该池的 Recall 上限"
            ),
        },
        "params": {
            "ks": list(ks),
            "val_ratio": val_ratio,
            "channel_top_k": channel_top_k,
            "top_neighbors": top_neighbors,
            "half_life_hours": half_life_hours,
            "min_cooccur": min_cooccur,
            "sequence_window": sequence_window,
            "rrf_k": rrf_k,
            "weight_grid": [float(weight) for weight in weight_grid],
            "hot_weight": 1.0,
        },
        "fusion": fusion,
    }
    report["findings"] = build_findings(report)
    return report


def build_findings(report: Mapping[str, Any]) -> list[str]:
    """把指标差、覆盖率与最优点拼成结论，明确回答「融合是否值得上线」。"""
    fusion = report["fusion"]
    reference = fusion["hot_only"]["metrics"]
    ks = [int(k) for k in report["params"]["ks"]]
    ndcg_key = "ndcg@10" if 10 in ks else f"ndcg@{ks[0]}"
    recall_key = "recall@50" if 50 in ks else f"recall@{ks[-1]}"
    findings: list[str] = []

    findings.append(
        "纯热度（权重全 0，只有 50 个热度候选）{ndcg_key} {ndcg} / {recall_key} {recall}；"
        "该基数的用户集合（{users} 个，含 ItemCF 冷用户）与词表（三通道并集）"
        "与单通道报告不同，绝对值和它们不能直接对表，只能在本报告内比差值".format(
            ndcg_key=ndcg_key,
            recall_key=recall_key,
            ndcg=reference[ndcg_key],
            recall=reference[recall_key],
            users=report["protocol"]["users_evaluated"],
        )
    )

    weight_configs = {
        name: block
        for name, block in fusion.items()
        if block["kind"] == "weighted"
    }
    rrf_configs = {
        name: block for name, block in fusion.items() if block["kind"] == "rrf"
    }
    best_name = max(
        weight_configs,
        key=lambda name: (
            weight_configs[name]["metrics"][ndcg_key],
            weight_configs[name]["metrics"][recall_key],
        ),
    )
    best = weight_configs[best_name]["metrics"]
    best_rrf_name = max(
        rrf_configs,
        key=lambda name: (
            rrf_configs[name]["metrics"][ndcg_key],
            rrf_configs[name]["metrics"][recall_key],
        ),
    )
    best_rrf = rrf_configs[best_rrf_name]["metrics"]

    findings.append(
        "归一化加权的最优点是 {name}：{ndcg_key} {ndcg}（相对热度 {d_ndcg:+.6f}）/ "
        "{recall_key} {recall}（相对热度 {d_recall:+.6f}）".format(
            name=best_name,
            ndcg_key=ndcg_key,
            recall_key=recall_key,
            ndcg=best[ndcg_key],
            recall=best[recall_key],
            d_ndcg=best[ndcg_key] - reference[ndcg_key],
            d_recall=best[recall_key] - reference[recall_key],
        )
    )
    findings.append(
        "RRF 最好是 {name}：{ndcg_key} {ndcg}（相对热度 {d_ndcg:+.6f}）/ "
        "{recall_key} {recall}（相对热度 {d_recall:+.6f}）".format(
            name=best_rrf_name,
            ndcg_key=ndcg_key,
            recall_key=recall_key,
            ndcg=best_rrf[ndcg_key],
            recall=best_rrf[recall_key],
            d_ndcg=best_rrf[ndcg_key] - reference[ndcg_key],
            d_recall=best_rrf[recall_key] - reference[recall_key],
        )
    )

    control = fusion["union_hot_order"]["metrics"]
    control_same = (
        control[ndcg_key] == reference[ndcg_key]
        and control[recall_key] == reference[recall_key]
    )
    findings.append(
        "只扩池不重排（并集后仍按热度排序）：{ndcg_key} {ndcg}（{d_ndcg:+.6f}）/ "
        "{recall_key} {recall}（{d_recall:+.6f}）。{explain}".format(
            ndcg_key=ndcg_key,
            recall_key=recall_key,
            ndcg=control[ndcg_key],
            recall=control[recall_key],
            d_ndcg=control[ndcg_key] - reference[ndcg_key],
            d_recall=control[recall_key] - reference[recall_key],
            explain=(
                "与纯热度完全相同：热度通道已把 {k} 个候选位填满，并集多出来的候选"
                "全部落在截断线之后，所以 K≤{k} 的「覆盖增益」结构性为 0".format(
                    k=report["protocol"]["channel_top_k"]
                )
                if control_same
                else "这部分是纯覆盖增益；加权最优点相对该对照的增量 {d2_ndcg:+.6f} / "
                "{d2_recall:+.6f} 才是排序增益".format(
                    d2_ndcg=best[ndcg_key] - control[ndcg_key],
                    d2_recall=best[recall_key] - control[recall_key],
                )
            ),
        )
    )

    candidates = report["candidates"]
    coverage = candidates["mean_user_coverage"]
    findings.append(
        "候选池对留出正例的覆盖率（每用户命中比例平均，可直接当 Recall 上限）："
        "热度 {hot}、双塔 {vector}、ItemCF {itemcf}、并集 {union}；并集每用户平均 "
        "{size} 个候选。并集上限比热度高 {gap:+.6f}，但最优点实际只取到 {best}".format(
            hot=coverage["hot"],
            vector=coverage["vector"],
            itemcf=coverage["itemcf"],
            union=coverage["union"],
            size=candidates["mean_pool_size"]["union"],
            gap=coverage["union"] - coverage["hot"],
            best=best[recall_key],
        )
    )

    wins_ndcg = best[ndcg_key] > reference[ndcg_key]
    wins_recall = best[recall_key] > reference[recall_key]
    if wins_ndcg and wins_recall:
        findings.append(
            "结论：融合值得上线——{name} 同时超过纯热度（{ndcg_key} {ndcg} vs "
            "{base_ndcg}，{recall_key} {recall} vs {base_recall}），建议以 hot=1.0 / "
            "vector={wv} / itemcf={wi} 上线，并在线上继续 A/B 确认".format(
                name=best_name,
                ndcg_key=ndcg_key,
                recall_key=recall_key,
                ndcg=best[ndcg_key],
                base_ndcg=reference[ndcg_key],
                recall=best[recall_key],
                base_recall=reference[recall_key],
                wv=fusion[best_name]["weights"]["vector"],
                wi=fusion[best_name]["weights"]["itemcf"],
            )
        )
    else:
        lost = []
        if not wins_ndcg:
            lost.append(
                "{} {} ≤ 热度 {}".format(ndcg_key, best[ndcg_key], reference[ndcg_key])
            )
        if not wins_recall:
            lost.append(
                "{} {} ≤ 热度 {}".format(
                    recall_key, best[recall_key], reference[recall_key]
                )
            )
        if wins_ndcg:
            # NDCG 涨了但召回没涨：说明只是热门候选内部换位，没有把新正例拉进头部。
            findings.append(
                "结论：融合不值得上线——最优点 {name} 的 {recall_key} 只有 {recall}"
                "（相对热度 {d_recall:+.6f}，等于没变），仅 {ndcg_key} 微增 "
                "{d_ndcg:+.6f}，属于热门候选内部重排而非覆盖增益；并集池上限 "
                "{union} 高于热度池 {hot}，但热度通道已经填满 {k} 个候选位，"
                "新候选只能排在截断线之外。建议线上保持纯热度通道，双塔/ItemCF "
                "不并进 Feed（若要保留，最多用作排序特征而非独立召回通道）".format(
                    name=best_name,
                    recall_key=recall_key,
                    recall=best[recall_key],
                    d_recall=best[recall_key] - reference[recall_key],
                    ndcg_key=ndcg_key,
                    d_ndcg=best[ndcg_key] - reference[ndcg_key],
                    union=coverage["union"],
                    hot=coverage["hot"],
                    k=report["protocol"]["channel_top_k"],
                )
            )
        else:
            findings.append(
                "结论：融合不值得上线——所有加权组合都没能同时超过纯热度（{lost}）。"
                "并集只把候选池上限从 {hot} 抬到 {union}，但新增候选在排序里抢占了"
                "热门位置，净增益为负；线上应保持纯热度通道，双塔/ItemCF 不并进 "
                "Feed".format(
                    lost="；".join(lost),
                    hot=coverage["hot"],
                    union=coverage["union"],
                )
            )
    return findings


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="Feed 多路召回融合离线评估")
    parser.add_argument("--bundle", type=Path, required=True, help="双塔 bundle 目录")
    parser.add_argument("--interactions", type=Path, required=True, help="规范交互 CSV")
    parser.add_argument("--output", type=Path, required=True, help="输出评估 JSON")
    parser.add_argument(
        "--channel-top-k", type=int, default=DEFAULT_CHANNEL_TOP_K, help="单通道候选数"
    )
    parser.add_argument(
        "--top-neighbors", type=int, default=DEFAULT_TOP_NEIGHBORS, help="ItemCF 邻居数"
    )
    parser.add_argument("--k", type=int, nargs="+", default=list(DEFAULT_KS))
    parser.add_argument("--val-ratio", type=float, default=DEFAULT_VAL_RATIO)
    parser.add_argument("--rrf-k", type=int, default=RRF_K)
    parser.add_argument(
        "--batch-size", type=int, default=DEFAULT_BATCH_SIZE, help="双塔打分批大小"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """执行融合评估并写出 JSON 报告。"""
    args = parse_args(argv)
    report = evaluate_feed_fusion(
        bundle_dir=args.bundle,
        interactions_path=args.interactions,
        val_ratio=args.val_ratio,
        ks=tuple(args.k),
        channel_top_k=args.channel_top_k,
        top_neighbors=args.top_neighbors,
        rrf_k=args.rrf_k,
        batch_size=args.batch_size,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    for line in report["findings"]:
        print(f"feed fusion: {line}")
    print(
        "feed fusion written to {path}: users={users} pool={pool}".format(
            path=args.output,
            users=report["protocol"]["users_evaluated"],
            pool=report["candidates"]["mean_pool_size"],
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
