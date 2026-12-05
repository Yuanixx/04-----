#!/usr/bin/env python3
"""离线召回评估：用与训练完全相同的时间切分计算 Recall@K / NDCG@K，并与热度基线对比。

为什么必须有这一步：``recall-two-tower`` 此前只证明「向量落库 + 在线读到了它」，
证明不了「这套向量比人人都推热门更强」。没有基线对比的召回上线，等于用工程链路
替代了效果判断。

口径（与训练严格一致，避免泄漏）：

1. ``load_or_create_interactions`` 读入交互，``time_based_split`` 按时间切出验证段，
   保证 ``train_max_timestamp < validation_min_timestamp``；
2. 训练段的正反馈构成「已见集合」，评估时从候选里剔除——不剔除会把记忆当召回；
3. 用户向量、笔记向量都取自导出到 pgvector 的同一份 bundle（已 L2 归一化），
   打分即余弦相似度；
4. Recall@K = 命中数 / (该用户可召回留出正例数 + 不可召回正例数)（标准全量召回口径，
   不做 min(pos,K) 截断）；NDCG@K 用二元相关性，理想排序长度按 min(总正例数, K)；
5. 不在 bundle 词表里的物品物理上不可召回：它们既不能算「命中」，也不能被当成「没有
   正例」而剔出评估。凡是用户本身在 bundle 里、但留出正例物品不在词表的，一律先按
   用户记账（``truth_unindexable``），再按 miss 计入 Recall/NDCG 的分母。所以不允许
   通过裁剪候选（如导出口的 ``--export-min-positives``）把留出正例整批丢掉来抬高指标
   —— 那部分正例只会从分母里的「可召回」挪到「不可召回」，指标不会凭空变好；
   用户不在 bundle 时其整套正例都不参与评估（用户维度本来就不评估），也不进不可召回统计；
6. 热度基线用训练段正反馈计数排序，同样剔除已见集合，代表「不做个性化」的下限；
   基线必须与模型共用上面这套分母，否则两者的差距里会混进分母差异。

门禁：默认要求模型的 NDCG@10 严格高于热度基线、Recall@50 不低于基线，
并可加 Recall@20 绝对下限；不达标直接非零退出，由 CI 阻断。
主门禁选 NDCG 而非 Recall，是因为小目录下两者在深层截断容易双双饱和成 1.0。
指标同时写入 JSON，供文档与回归对比。

运行示例::

    python ml/scripts/evaluate_recall.py \\
        --bundle /tmp/models/two_tower \\
        --interactions /tmp/fixture/interactions.csv \\
        --output-dir artifacts/recall
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

from scripts.baseline_data import (  # noqa: E402
    DEFAULT_VAL_RATIO,
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    POSITIVE_EVENT_TYPES,
    validate_interactions,
    time_based_split,
)
from scripts.export_recall_index import (  # noqa: E402
    ID_MAPPING_FILE,
    NOTE_EMBEDDINGS_FILE,
    USER_EMBEDDINGS_FILE,
    align_vectors,
    l2_normalize,
)

DEFAULT_KS = (10, 20, 50)
# 门禁需要的截断位置固定补齐：主门禁看头部排序质量，覆盖门禁看深召回。
REQUIRED_KS = (10, 20, 50)
NDCG_GATE_K = 10
COVERAGE_GATE_K = 50
GATE_K = 20
REPORT_SCHEMA_VERSION = "recall-eval-v1"


def load_bundle_vectors(
    bundle_dir: Path,
    *,
    allow_zero_ids: bool = False,
) -> tuple[list[int], np.ndarray, list[int], np.ndarray]:
    """读取训练 bundle 并对齐主键，返回 ``(user_ids, user_vecs, note_ids, note_vecs)``。

    ``allow_zero_ids`` 只给离线研究数据用（例如 Qilin 的 0-based user_idx）；
    数据库导出仍然要求正整数主键，不能靠这个开关绕过线上约束。

    Raises:
        ValueError: 缺少文件、维度不合法、索引非连续或主键非正整数。
    """
    user_path = bundle_dir / USER_EMBEDDINGS_FILE
    note_path = bundle_dir / NOTE_EMBEDDINGS_FILE
    mapping_path = bundle_dir / ID_MAPPING_FILE
    for path in (user_path, note_path, mapping_path):
        if not path.is_file():
            raise ValueError(f"缺少 bundle 文件 {path}")

    mapping = json.loads(mapping_path.read_text(encoding="utf-8"))
    if not isinstance(mapping, dict):
        raise ValueError(f"{mapping_path} 顶层必须是 JSON 对象")
    user_vectors = np.load(user_path, allow_pickle=False)
    note_vectors = np.load(note_path, allow_pickle=False)
    user_ids, user_vectors = align_vectors(
        mapping.get("user_id_to_idx", {}),
        user_vectors,
        label="user",
        allow_zero=allow_zero_ids,
    )
    note_ids, note_vectors = align_vectors(
        mapping.get("note_id_to_idx", {}),
        note_vectors,
        label="note",
        allow_zero=allow_zero_ids,
    )
    return (
        user_ids,
        l2_normalize(user_vectors),
        note_ids,
        l2_normalize(note_vectors),
    )


def positive_mask(frame: pd.DataFrame) -> np.ndarray:
    """与 ``select_positive_interactions`` 同口径的正样本布尔掩码（保留行序）。"""
    mask = frame["event_type"].isin(list(POSITIVE_EVENT_TYPES))
    label_columns = [
        column
        for column in OPTIONAL_INTERACTION_LABEL_COLUMNS
        if column in frame.columns
    ]
    if label_columns:
        mask = mask | frame[label_columns].max(axis=1).gt(0)
    return mask.to_numpy(dtype=bool)


def build_eval_sets(
    interactions_path: Path,
    *,
    user_ids: Sequence[int],
    note_ids: Sequence[int],
    val_ratio: float,
) -> dict[str, Any]:
    """按时间切分构造训练已见集合与验证留出正样本。

    口径: 验证段正反馈里「用户不在 bundle」的行整体不参与评估（用户维度不评估），
    「用户在 bundle 但物品不在词表」的行单独记进 ``truth_unindexable``，后续按
    必不命中计入分母——否则裁剪候选就能靠丢弃留出正例把指标刷上去。

    Returns:
        dict: ``train_seen``（用户主键 → 笔记下标集合）、``eval_truth``（用户主键 →
        可召回留出正例下标集合；唯一正例不可召回的用户也会保留，集合为空）、
        ``truth_unindexable``（用户主键 → 不可召回留出正例行数）、
        ``unindexable_positive_rows``（不可召回正例总行数）、
        ``positive_validation_rows``（验证段正反馈总行数）、
        ``item_counts``（训练段正反馈计数，用于热度基线）与行列统计。
    """
    frame = validate_interactions(pd.read_csv(interactions_path), min_rows=10)
    train_idx, val_idx = time_based_split(frame, val_ratio=val_ratio)

    user_index = {int(user_id): position for position, user_id in enumerate(user_ids)}
    note_index = {int(note_id): position for position, note_id in enumerate(note_ids)}
    mask = positive_mask(frame)
    user_column = frame["user_id"].to_numpy()
    note_column = frame["note_id"].to_numpy()

    train_seen: dict[int, set[int]] = defaultdict(set)
    item_counts = np.zeros(len(note_ids), dtype=np.float64)
    for row in train_idx:
        if not mask[row]:
            continue
        user_id = int(user_column[row])
        note_id = int(note_column[row])
        if user_id not in user_index or note_id not in note_index:
            continue
        position = note_index[note_id]
        train_seen[user_id].add(position)
        item_counts[position] += 1.0

    eval_truth: dict[int, set[int]] = defaultdict(set)
    truth_unindexable: dict[int, int] = defaultdict(int)
    positive_validation_rows = 0
    unindexable_positive_rows = 0
    for row in val_idx:
        if not mask[row]:
            continue
        positive_validation_rows += 1
        user_id = int(user_column[row])
        note_id = int(note_column[row])
        if user_id not in user_index:
            continue
        if note_id not in note_index:
            # 物品不在 bundle 词表：不可召回。按用户记账，评估时当 miss 计入分母，
            # 避免「没进候选」被当成「没这个正例」而静默抬高指标。
            truth_unindexable[user_id] += 1
            unindexable_positive_rows += 1
            continue
        position = note_index[note_id]
        # 训练段已见过的物料不算召回命中：这是防止“记忆当召回”的关键一步。
        if position in train_seen[user_id]:
            continue
        eval_truth[user_id].add(position)

    # 只有不可召回正例的用户仍要留在评估里：分母非零、分子为 0，才如实反映 miss。
    evaluated_truth = {
        user: set(eval_truth.get(user, ()))
        for user in set(eval_truth) | set(truth_unindexable)
        if eval_truth.get(user) or truth_unindexable.get(user)
    }
    return {
        "train_seen": train_seen,
        "eval_truth": evaluated_truth,
        "truth_unindexable": dict(truth_unindexable),
        "unindexable_positive_rows": int(unindexable_positive_rows),
        "positive_validation_rows": int(positive_validation_rows),
        "item_counts": item_counts,
        "rows": {
            "total": int(len(frame)),
            "train": int(len(train_idx)),
            "validation": int(len(val_idx)),
        },
        "positive_rows": int(mask.sum()),
        "users": user_index,
    }


def rank_items(
    scores: np.ndarray,
    *,
    seen: set[int],
    top_k: int,
) -> list[int]:
    """按分数降序返回 Top-K 下标，已见物料不参与排序。"""
    if top_k <= 0:
        return []
    order = np.argsort(-scores, kind="stable")
    picked: list[int] = []
    for position in order:
        index = int(position)
        if index in seen:
            continue
        picked.append(index)
        if len(picked) >= top_k:
            break
    return picked


def recall_at_k(
    ranking: Sequence[int], truth: set[int], *, unindexable: int = 0
) -> float:
    """命中数 / 留出正样本总数；``unindexable`` 是不可召回正例，按 miss 计入分母。

    分母 = 可召回留出的去重物品数 + 不可召回正例行数；两者都为 0 时返回 0
    （调用方已过滤该情形）。不可召回正例必然不命中，所以只能拉低指标。
    """
    total = len(truth) + max(int(unindexable), 0)
    if total <= 0:
        return 0.0
    hits = sum(1 for index in ranking if index in truth)
    return hits / float(total)


def ndcg_at_k(
    ranking: Sequence[int],
    truth: set[int],
    *,
    ideal_len: int | None = None,
) -> float:
    """二元相关性 NDCG@K；分母按 ``min(总正例数, K)`` 的理想排序计算（总正例数默认 ``|truth|``）。

    ``ideal_len`` 用来把不可召回正例也算进理想排序长度（``min(总正例数, K)``），
    使它们在 NDCG 里同样按 miss 计罚；不传时退化为 ``min(|truth|, 排序长度)``。
    """
    if not truth or not ranking:
        return 0.0
    dcg = sum(
        1.0 / math.log2(rank + 2.0)
        for rank, index in enumerate(ranking)
        if index in truth
    )
    length = min(len(truth), len(ranking)) if ideal_len is None else int(ideal_len)
    ideal = sum(1.0 / math.log2(position + 2.0) for position in range(length))
    return dcg / ideal if ideal > 0 else 0.0


def evaluate(
    *,
    bundle_dir: Path,
    interactions_path: Path,
    val_ratio: float = DEFAULT_VAL_RATIO,
    ks: Sequence[int] = DEFAULT_KS,
    allow_zero_ids: bool = False,
) -> dict[str, Any]:
    """计算模型与热度基线在同一批用户上的 Recall@K / NDCG@K。

    分母口径：每用户正例总数 = 可召回留出正例 + 不可召回正例（不在 bundle 词表）。
    不可召回部分必然不命中，只进分母，所以裁剪候选无法靠丢弃留出正例抬高指标；
    模型与热度基线共用同一个分母、同一套已见剔除，比较才公平。

    门禁固定读取 NDCG@10 / Recall@50 / Recall@20，因此无论调用方传入哪些 K，
    都会把这三个位置补进去，保证报告里永远存在门禁所需的键
    （否则门禁会因为“没算这个 K”而误判通过）。
    """
    ks = tuple(sorted({int(k) for k in ks} | set(REQUIRED_KS)))
    user_ids, user_vectors, note_ids, note_vectors = load_bundle_vectors(
        bundle_dir, allow_zero_ids=allow_zero_ids
    )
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

    user_index: Mapping[int, int] = sets["users"]
    evaluated_users = sorted(
        user for user in eval_truth if int(user) in user_index
    )
    user_rows = np.asarray(
        [user_index[int(user)] for user in evaluated_users], dtype=np.int64
    )
    scores = user_vectors[user_rows] @ note_vectors.T

    max_k = max(ks)
    model_ranking: dict[int, list[int]] = {}
    baseline_ranking: dict[int, list[int]] = {}
    popularity_scores = sets["item_counts"]
    for row, user in enumerate(evaluated_users):
        seen = sets["train_seen"].get(int(user), set())
        model_ranking[int(user)] = rank_items(
            scores[row], seen=seen, top_k=max_k
        )
        baseline_ranking[int(user)] = rank_items(
            popularity_scores, seen=seen, top_k=max_k
        )

    def score_block(rankings: Mapping[int, list[int]]) -> dict[str, float]:
        block: dict[str, float] = {}
        for k in ks:
            recalls = [
                recall_at_k(
                    rankings[int(user)][:k],
                    eval_truth[int(user)],
                    unindexable=unindexable_of(user),
                )
                for user in evaluated_users
            ]
            ndcgs = [
                ndcg_at_k(
                    rankings[int(user)][:k],
                    eval_truth[int(user)],
                    ideal_len=min(
                        len(eval_truth[int(user)]) + unindexable_of(user), k
                    ),
                )
                for user in evaluated_users
            ]
            block[f"recall@{k}"] = round(float(np.mean(recalls)), 6)
            block[f"ndcg@{k}"] = round(float(np.mean(ndcgs)), 6)
        return block

    unindexable_rows = int(sets["unindexable_positive_rows"])
    positive_validation_rows = int(sets["positive_validation_rows"])
    return {
        "schema": REPORT_SCHEMA_VERSION,
        "bundle": str(bundle_dir),
        "interactions": str(interactions_path),
        "val_ratio": val_ratio,
        "ks": list(ks),
        "rows": sets["rows"],
        "positive_rows": sets["positive_rows"],
        "items": len(note_ids),
        "users_in_bundle": len(user_ids),
        "users_evaluated": len(evaluated_users),
        # 所有用户（含只有一个不可召回正例的用户）都算进来，与召回分母一致。
        "mean_truth_per_user": round(
            float(
                np.mean(
                    [
                        len(eval_truth[int(u)]) + unindexable_of(u)
                        for u in evaluated_users
                    ]
                )
            ),
            4,
        ),
        "unindexable_positive_rows": unindexable_rows,
        "unindexable_positive_ratio": (
            round(unindexable_rows / float(positive_validation_rows), 6)
            if positive_validation_rows
            else 0.0
        ),
        "mean_unindexable_per_user": round(
            float(
                np.mean([unindexable_of(u) for u in evaluated_users])
            ),
            4,
        ),
        "model": score_block(model_ranking),
        "popularity_baseline": score_block(baseline_ranking),
    }


def check_gates(
    report: Mapping[str, Any],
    *,
    min_recall_at_k: float,
    require_baseline_win: bool,
) -> list[str]:
    """返回不满足的门禁说明；空列表表示通过。

    为什么主门禁用 NDCG@10 而不是 Recall@K：在几百条物料的小目录里，
    模型与热度基线在 K=20/50 都容易双双饱和到 1.0，用 Recall 比较会得出
    “打平”的假结论；NDCG 关注命中位置，能区分“头部排序更好”与“都命中但顺序不同”。
    """
    failures: list[str] = []
    model = report["model"]
    baseline = report["popularity_baseline"]
    recall_key = f"recall@{GATE_K}"
    ndcg_key = f"ndcg@{NDCG_GATE_K}"
    coverage_key = f"recall@{COVERAGE_GATE_K}"

    if model[recall_key] < min_recall_at_k:
        failures.append(
            f"模型 {recall_key}={model[recall_key]} 低于绝对下限 {min_recall_at_k}"
        )
    if require_baseline_win:
        if model[ndcg_key] <= baseline[ndcg_key]:
            failures.append(
                f"模型 {ndcg_key}={model[ndcg_key]} 未超过热度基线 {baseline[ndcg_key]}"
            )
        if model[coverage_key] < baseline[coverage_key]:
            failures.append(
                f"模型 {coverage_key}={model[coverage_key]} 低于热度基线 {baseline[coverage_key]}"
            )
    return failures


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="离线召回评估（Recall@K / NDCG@K）")
    parser.add_argument("--bundle", type=Path, required=True, help="训练输出目录")
    parser.add_argument("--interactions", type=Path, required=True)
    parser.add_argument("--val-ratio", type=float, default=DEFAULT_VAL_RATIO)
    parser.add_argument(
        "--k",
        type=int,
        nargs="+",
        default=list(DEFAULT_KS),
        help="评估的截断位置",
    )
    parser.add_argument(
        "--min-recall-at-20",
        type=float,
        default=0.0,
        help="绝对下限；默认 0 表示只做基线对比",
    )
    parser.add_argument(
        "--no-require-baseline-win",
        action="store_true",
        help="关闭“必须优于热度基线”门禁（仅用于诊断运行）",
    )
    parser.add_argument("--output-dir", type=Path, default=None)
    parser.add_argument(
        "--allow-zero-based-ids",
        action="store_true",
        help="允许主键 0（仅离线研究数据，如 Qilin 的 0-based user_idx）；数据库导出仍严格",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """执行评估、写报告并应用门禁。"""
    args = parse_args(argv)
    report = evaluate(
        bundle_dir=args.bundle,
        interactions_path=args.interactions,
        val_ratio=args.val_ratio,
        ks=tuple(args.k),
        allow_zero_ids=args.allow_zero_based_ids,
    )
    failures = check_gates(
        report,
        min_recall_at_k=args.min_recall_at_20,
        require_baseline_win=not args.no_require_baseline_win,
    )
    report["gates"] = {
        "min_recall_at_20": args.min_recall_at_20,
        "require_baseline_win": not args.no_require_baseline_win,
        "failures": failures,
        "passed": not failures,
    }

    if args.output_dir is not None:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        (args.output_dir / "recall_eval.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    gate_key = f"recall@{GATE_K}"
    print(
        "recall eval: users={users} items={items} mean_truth={truth} "
        "model[{k}]={model} baseline[{k}]={baseline}".format(
            users=report["users_evaluated"],
            items=report["items"],
            truth=report["mean_truth_per_user"],
            k=gate_key,
            model=report["model"][gate_key],
            baseline=report["popularity_baseline"][gate_key],
        )
    )
    print(
        "recall eval detail: model={model} baseline={baseline}".format(
            model=report["model"], baseline=report["popularity_baseline"]
        )
    )
    if failures:
        for failure in failures:
            print(f"recall eval gate failed: {failure}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
