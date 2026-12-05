#!/usr/bin/env python3
"""ItemCF 召回通道的离线质量评估：与召回评估同口径的 Recall@K / NDCG@K。

为什么需要它：``build_itemcf.py`` 只产相似表并检查覆盖率，证明不了「按相似表
扩散比人人都推热门更强」。ItemCF 是独立召回通道，没有离线指标就等于把效果
判断交给线上碰运气。

口径（与 ``evaluate_recall.py`` 完全一致，避免两条通道的指标不可比）：

1. 切分复用 ``time_based_split``（经 ``build_eval_sets``），保证训练段与验证段
   严格按时间分离；相似表只用训练段的明确正反馈构建，验证段不参与建表；
2. 候选集合 = 训练段出现过的全部 ``note_id``（升序），训练已见物品从候选里剔除；
3. 验证段正反馈里「用户不在候选」的行整体不参与评估；「用户在候选但物品不在
   词表」的行按 miss 计入分母（``recall_at_k(unindexable=...)``、
   ``ndcg_at_k(ideal_len=...)``），裁剪候选不能靠丢正例抬高指标；
4. 用户打分 = 其训练段正反馈物品作为种子，对每个种子取相似表里的 top-N 邻居
   后按分数求和（``SCORE_AGGREGATION``），排序取 top-K；没有种子的冷用户跳过
   并计数，不参与均值（热度基线用同一批用户，保证双方分母一致）；
5. 热度基线 = 训练段正反馈计数排序，同一分母、同一已见剔除。

相似度公式全部来自 ``build_itemcf.build_similarity``（时间衰减共现 + 余弦归一 +
每物品 top-K 截断），本脚本不复制任何公式，只做「训练段切片 + 打分 + 指标」。

运行示例::

    python ml/scripts/evaluate_itemcf.py \\
        --interactions interactions.csv --output itemcf_recall.json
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

import pandas as pd  # noqa: E402

from scripts.baseline_data import (  # noqa: E402
    DEFAULT_VAL_RATIO,
    positive_mask,
    time_based_split,
    validate_interactions,
)
from scripts.build_itemcf import (  # noqa: E402
    DEFAULT_HALF_LIFE_HOURS,
    DEFAULT_MIN_COOCCUR,
    DEFAULT_SEQUENCE_WINDOW,
    build_similarity,
)
from scripts.evaluate_recall import (  # noqa: E402
    build_eval_sets,
    ndcg_at_k,
    recall_at_k,
)

REPORT_SCHEMA_VERSION = "itemcf-recall-v1"
DEFAULT_TOP_NEIGHBORS = 50
DEFAULT_KS = (10, 20, 50)
# 多个种子命中同一邻居时分数累加：协同证据越多越可信。取 max 会让「只有一个
# 强种子」的物品压过「众多种子一致指向」的物品，与 ItemCF 的聚合语义相反。
SCORE_AGGREGATION = "sum"


def load_frame(path: Path) -> pd.DataFrame:
    """读取规范交互 CSV，走与训练相同的契约校验（至少 10 行）。"""
    return validate_interactions(pd.read_csv(path), min_rows=10)


def training_positive_records(
    frame: pd.DataFrame, train_idx: Sequence[int], mask: Sequence[bool]
) -> list[dict[str, Any]]:
    """把训练段正反馈行整形为 ``build_similarity`` 需要的记录。

    字段与 ``build_itemcf._load_rows`` 一致（``user_id``/``note_id``/``timestamp``），
    区别只在于先按时间切分取训练段，避免验证段泄漏进相似表。
    """
    user_column = frame["user_id"].to_numpy()
    note_column = frame["note_id"].to_numpy()
    stamp_column = frame["timestamp"].to_numpy()
    records: list[dict[str, Any]] = []
    for row in train_idx:
        if not mask[row]:
            continue
        records.append(
            {
                "user_id": str(user_column[row]),
                "note_id": str(note_column[row]),
                "timestamp": int(stamp_column[row]),
            }
        )
    return records


def build_neighbor_table(
    records: Sequence[Mapping[str, Any]],
    *,
    top_neighbors: int,
    half_life_hours: float,
    min_cooccur: int,
    sequence_window: int,
) -> tuple[dict[str, list[tuple[str, float]]], dict[str, Any]]:
    """调用 ``build_similarity`` 得到相似表，并转成便于求和的可变结构。

    Returns:
        tuple: ``(邻居表, 原始作业结果)``；邻居表为
        ``note_id -> [(neighbor_id, score), ...]``，顺序即相似度降序。
    """
    result = build_similarity(
        records,
        top_k=top_neighbors,
        min_cooccur=min_cooccur,
        half_life_hours=half_life_hours,
        sequence_window=sequence_window,
    )
    table: dict[str, list[tuple[str, float]]] = {
        str(note): [(str(other), float(score)) for other, score in pairs]
        for note, pairs in result["similarities"].items()
    }
    return table, result


def score_user(
    seeds: Sequence[int],
    neighbors: Mapping[int, Sequence[tuple[int, float]]],
    *,
    seen: set[int],
    top_k: int,
) -> list[int]:
    """聚合各种子的邻居相似度并返回 Top-K 物品下标，已见物品不参与排序。

    Args:
        seeds: 用户训练段正反馈物品在候选集里的下标（升序，保证浮点求和顺序确定）。
        neighbors: 物品下标 → ``[(邻居下标, 相似度), ...]``。
        seen: 训练已见物品下标，排序时跳过。
        top_k: 截断长度。

    Returns:
        list[int]: 按分数降序、同分按物品下标升序的 Top-K。
    """
    scores: dict[int, float] = defaultdict(float)
    for seed in seeds:
        for position, score in neighbors.get(int(seed), ()):
            scores[position] += score
    picked: list[int] = []
    for position, _ in sorted(scores.items(), key=lambda item: (-item[1], item[0])):
        if position in seen:
            continue
        picked.append(position)
        if len(picked) >= top_k:
            break
    return picked


def popularity_order(item_counts: Sequence[float]) -> list[int]:
    """训练段正反馈计数的全局排序，与 ``rank_items`` 的稳定降序同序。"""
    return sorted(
        range(len(item_counts)),
        key=lambda position: (-float(item_counts[position]), position),
    )


def rank_by_order(
    order: Sequence[int], *, seen: set[int], top_k: int
) -> list[int]:
    """按预计算的全局热度顺序取 Top-K，跳过训练已见物品。"""
    picked: list[int] = []
    for position in order:
        if position in seen:
            continue
        picked.append(int(position))
        if len(picked) >= top_k:
            break
    return picked


def evaluate_itemcf(
    *,
    interactions_path: Path,
    top_neighbors: int = DEFAULT_TOP_NEIGHBORS,
    ks: Sequence[int] = DEFAULT_KS,
    val_ratio: float = DEFAULT_VAL_RATIO,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_cooccur: int = DEFAULT_MIN_COOCCUR,
    sequence_window: int = DEFAULT_SEQUENCE_WINDOW,
) -> dict[str, Any]:
    """计算 ItemCF 与热度基线在同一批用户、同一分母上的 Recall@K / NDCG@K。

    Raises:
        ValueError: 没有任何可评估用户（留出正例为空或全部为冷用户）。
    """
    ks = tuple(sorted({int(k) for k in ks}))
    frame = load_frame(interactions_path)
    mask = positive_mask(frame)
    train_idx, val_idx = time_based_split(frame, val_ratio=val_ratio)

    train_frame = frame.iloc[train_idx]
    user_ids = sorted({int(value) for value in train_frame["user_id"]})
    note_ids = sorted({int(value) for value in train_frame["note_id"]})
    note_index = {note_id: position for position, note_id in enumerate(note_ids)}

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
        position = note_index.get(int(note))
        if position is None:
            continue
        neighbors[position] = [
            (note_index[int(other)], score)
            for other, score in pairs
            if int(other) in note_index
        ]

    # 候选与分母口径全部复用召回评估的实现，两条通道的指标可直接对比。
    sets = build_eval_sets(
        interactions_path,
        user_ids=user_ids,
        note_ids=note_ids,
        val_ratio=val_ratio,
    )
    eval_truth: Mapping[int, set[int]] = sets["eval_truth"]
    if not eval_truth:
        raise ValueError("验证段没有任何可评估的用户（留出正样本为空）")
    truth_unindexable: Mapping[int, int] = sets["truth_unindexable"]

    def unindexable_of(user: int) -> int:
        return int(truth_unindexable.get(int(user), 0))

    max_k = max(ks)
    order = popularity_order(sets["item_counts"])
    itemcf_rankings: dict[int, list[int]] = {}
    popularity_rankings: dict[int, list[int]] = {}
    cold_users = 0
    pool_hits = 0
    pool_truth = 0
    for user in sorted(int(value) for value in eval_truth):
        seen = sets["train_seen"].get(user, set())
        seeds = [position for position in sorted(seen) if position in neighbors]
        if not seeds:
            # 没有任何可扩散种子的冷用户：跳过，不把「无个性化信号」混进均值。
            cold_users += 1
            continue
        pool: set[int] = set()
        for seed in seeds:
            pool.update(position for position, _ in neighbors[seed])
        pool -= seen
        # 候选池上限：只有落在池里的留出正例才可能被排到，用于判断指标低是
        # 「排序差」还是「池子里根本没有正确答案」。
        pool_hits += len(pool & eval_truth[user])
        pool_truth += len(eval_truth[user])
        itemcf_rankings[user] = score_user(
            seeds, neighbors, seen=seen, top_k=max_k
        )
        popularity_rankings[user] = rank_by_order(order, seen=seen, top_k=max_k)

    evaluated_users = sorted(itemcf_rankings)
    if not evaluated_users:
        raise ValueError("所有可评估用户都没有 ItemCF 种子（相似表为空）")

    def score_block(rankings: Mapping[int, list[int]]) -> dict[str, float]:
        block: dict[str, float] = {}
        for k in ks:
            recalls = [
                recall_at_k(
                    rankings[user][:k],
                    eval_truth[user],
                    unindexable=unindexable_of(user),
                )
                for user in evaluated_users
            ]
            ndcgs = [
                ndcg_at_k(
                    rankings[user][:k],
                    eval_truth[user],
                    ideal_len=min(len(eval_truth[user]) + unindexable_of(user), k),
                )
                for user in evaluated_users
            ]
            block[f"recall@{k}"] = round(sum(recalls) / len(recalls), 6)
            block[f"ndcg@{k}"] = round(sum(ndcgs) / len(ndcgs), 6)
        return block

    itemcf_metrics = score_block(itemcf_rankings)
    popularity_metrics = score_block(popularity_rankings)

    unindexable_rows = int(sets["unindexable_positive_rows"])
    positive_validation_rows = int(sets["positive_validation_rows"])
    unindexable_ratio = (
        unindexable_rows / float(positive_validation_rows)
        if positive_validation_rows
        else 0.0
    )
    mean_truth_per_user = sum(
        len(eval_truth[user]) + unindexable_of(user) for user in evaluated_users
    ) / float(len(evaluated_users))
    stats = similarity_result["stats"]
    quality = similarity_result["quality"]

    report: dict[str, Any] = {
        "schema": REPORT_SCHEMA_VERSION,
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
            "positive_validation_rows": positive_validation_rows,
            "note": "time_based_split 严格时间边界，训练段 max(timestamp) < 验证段 min(timestamp)",
        },
        "protocol": {
            "vocabulary": (
                f"训练段出现过的全部 note_id（升序）共 {len(note_ids)} 个，"
                f"用户 {len(user_ids)} 个"
            ),
            "items_indexed": len(note_ids),
            "items_with_neighbors": int(stats["items_with_neighbors"]),
            "similarity_pairs": int(stats["pairs"]),
            "item_coverage": quality["item_coverage"],
            "mean_similarity": quality["mean_similarity"],
            "mean_truth_per_user": round(mean_truth_per_user, 4),
            "unindexable_positive_rows": unindexable_rows,
            "unindexable_positive_ratio": round(unindexable_ratio, 6),
            "recall_ceiling": round(1.0 - unindexable_ratio, 6),
            # 排序再好也只能命中池里的物品，这是 ItemCF 通道自身的可达上限。
            "candidate_pool_ceiling": (
                round(pool_hits / float(pool_truth), 6) if pool_truth else 0.0
            ),
        },
        "params": {
            "ks": list(ks),
            "val_ratio": val_ratio,
            "half_life_hours": half_life_hours,
            "min_cooccur": min_cooccur,
            "sequence_window": sequence_window,
        },
        "aggregation": SCORE_AGGREGATION,
        "top_neighbors": top_neighbors,
        "users_evaluated": len(evaluated_users),
        "cold_users": cold_users,
        "unindexable_positive_ratio": round(unindexable_ratio, 6),
        "itemcf": itemcf_metrics,
        "popularity": popularity_metrics,
    }
    report["findings"] = build_findings(report)
    return report


def build_findings(report: Mapping[str, Any]) -> list[str]:
    """把各项指标拼成一句话结论，避免只给数字让人自行发挥。"""
    itemcf = report["itemcf"]
    popularity = report["popularity"]
    ks = [int(k) for k in report["params"]["ks"]]
    findings: list[str] = []

    def pick() -> int:
        """头部排序看 K=10；调用方没算 10 时退到最小的 K。"""
        return 10 if 10 in ks else ks[0]

    ndcg_k = pick()
    recall_k = 50 if 50 in ks else ks[-1]
    ndcg_key = f"ndcg@{ndcg_k}"
    recall_key = f"recall@{recall_k}"

    def ratio(key: str) -> str:
        base = popularity[key]
        if not base:
            return "基线为 0，无法比较"
        return f"{itemcf[key] / base:.2f}×"

    findings.append(
        "ItemCF（聚合={agg}，top_neighbors={n}）{ndcg_key} {ndcg} / {recall_key} {recall}；"
        "热度基线 {ndcg_key} {b_ndcg} / {recall_key} {b_recall}，相对分别为 {r_ndcg} / "
        "{r_recall}".format(
            agg=report["aggregation"],
            n=report["top_neighbors"],
            ndcg_key=ndcg_key,
            recall_key=recall_key,
            ndcg=itemcf[ndcg_key],
            recall=itemcf[recall_key],
            b_ndcg=popularity[ndcg_key],
            b_recall=popularity[recall_key],
            r_ndcg=ratio(ndcg_key),
            r_recall=ratio(recall_key),
        )
    )
    protocol = report["protocol"]
    findings.append(
        "验证段 {rows} 条留出正例里有 {unindexable} 条不可召回（{share:.4%}），召回上限 "
        "{ceiling:.4f}；ItemCF 与热度基线共用该分母（每用户均值 {truth} 条正例）".format(
            rows=report["split"]["positive_validation_rows"],
            unindexable=protocol["unindexable_positive_rows"],
            share=protocol["unindexable_positive_ratio"],
            ceiling=protocol["recall_ceiling"],
            truth=protocol["mean_truth_per_user"],
        )
    )
    findings.append(
        "{evaluated} 个可评估用户进入均值，{cold} 个冷用户（训练段无正反馈或种子物品"
        "没有相似邻居）被跳过；相似表覆盖 {coverage:.4f} 的训练段物品、平均相似度 {sim}".format(
            evaluated=report["users_evaluated"],
            cold=report["cold_users"],
            coverage=protocol["item_coverage"],
            sim=protocol["mean_similarity"],
        )
    )
    findings.append(
        "种子 top-{n} 邻居并集构成的候选池在验证段只覆盖 {share:.4%} 的可召回正例，"
        "ItemCF 的 Recall 上限就是这个比例，指标低主要来自「池子里没有正确答案」"
        "而非排序公式".format(
            n=report["top_neighbors"],
            share=protocol["candidate_pool_ceiling"],
        )
    )
    wins_ndcg = itemcf[ndcg_key] > popularity[ndcg_key]
    wins_recall = itemcf[recall_key] >= popularity[recall_key]
    if wins_ndcg and wins_recall:
        findings.append(
            f"结论：ItemCF 在这套口径下同时优于热度基线（{ndcg_key} 与 {recall_key} 均不落后），"
            "可作为独立召回通道保留"
        )
    else:
        findings.append(
            "结论：ItemCF 在 {} 上低于热度基线，单靠协同扩散不能替代热度召回，"
            "上线时需要与热度通道混合而非替换".format(
                ndcg_key if not wins_ndcg else recall_key
            )
        )
    return findings


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="ItemCF 离线召回评估（Recall@K / NDCG@K）")
    parser.add_argument("--interactions", type=Path, required=True, help="规范交互 CSV")
    parser.add_argument("--output", type=Path, required=True, help="输出评估 JSON")
    parser.add_argument(
        "--top-neighbors",
        type=int,
        default=DEFAULT_TOP_NEIGHBORS,
        help="每个种子物品取多少个相似邻居",
    )
    parser.add_argument(
        "--k", type=int, nargs="+", default=list(DEFAULT_KS), help="评估的截断位置"
    )
    parser.add_argument("--val-ratio", type=float, default=DEFAULT_VAL_RATIO)
    parser.add_argument(
        "--half-life-hours",
        type=float,
        default=DEFAULT_HALF_LIFE_HOURS,
        help="时间衰减半衰期（小时），默认沿用 build_itemcf",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """执行评估并写出 JSON 报告。"""
    args = parse_args(argv)
    report = evaluate_itemcf(
        interactions_path=args.interactions,
        top_neighbors=args.top_neighbors,
        ks=tuple(args.k),
        val_ratio=args.val_ratio,
        half_life_hours=args.half_life_hours,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(
        "itemcf recall eval: users={users} cold={cold} itemcf={itemcf} "
        "popularity={popularity}".format(
            users=report["users_evaluated"],
            cold=report["cold_users"],
            itemcf=report["itemcf"],
            popularity=report["popularity"],
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
