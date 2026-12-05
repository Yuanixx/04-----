#!/usr/bin/env python3
"""在真实曝光数据上比较「几何融合」与 X 式「线性加权融合」的列表级效果。

为什么需要这一步：``RankingService`` 过去只能用六目标概率的加权几何平均，在线融合
权重没有离线证据可依。X 公开的推荐算法（xai-org/x-algorithm）采用

    Final Score = Σ(weight_i × P(action_i))

并在 ``xai-value-model/scoring.rs`` 里把负分偏移到正区间。本脚本用同一份真实曝光
数据、同一个 DCN-V2 六目标模型，分别按两种融合方式对验证请求排序，再比较
NDCG@10 / Recall@10 / 覆盖率，避免「凭直觉换公式」。

口径：

1. 按 ``request_id`` 分组切分，保证一次请求的全部曝光只落在训练段或验证段；
2. 特征统计只用训练段，避免验证标签泄漏；
3. 每个融合模式用完全相同的模型输出与候选集合，只改融合公式；
4. 相关性同时看 ``label_ctr``（点击）与分级相关度（点赞/收藏/评论/分享/停留），
   因为线性融合的价值主要体现在高价值动作而不只是点击。

运行示例::

    python ml/scripts/fusion_experiment.py \\
        --interactions /data/interactions.csv \\
        --output ml/verification/qilin-fusion.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

try:
    import torch
    from torch.utils.data import DataLoader, TensorDataset

    HAS_TORCH = True
except ImportError:  # pragma: no cover - 没装 torch 时仍允许导入打分/切分函数
    torch = None
    DataLoader = None
    TensorDataset = None
    HAS_TORCH = False

from scripts.baseline_data import (  # noqa: E402
    EVENT_LABELS,
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    validate_interactions,
)
from scripts.ranking_metrics import ndcg_at_k  # noqa: E402
from scripts.train_dcnv2 import (  # noqa: E402
    DCNV2,
    DCNV2_TASK_WEIGHTS,
    WeightedBCELoss,
    evaluate,
    prepare_tensors,
    train_epoch,
)

# 与 backend/ts-app/src/recommend/ranking/ranking.service.ts 的默认值保持一致。
GEOMETRIC_WEIGHTS = {
    "ctr": 0.2,
    "like": 0.2,
    "collect": 0.3,
    "dwell": 0.1,
    "comment": 0.15,
    "share": 0.05,
}
# X param.rs 的 click/favorite/retweet/reply/share/dwell，映射到本项目六目标。
LINEAR_WEIGHTS = {
    "ctr": 0.274,
    "like": 0.708,
    "collect": 1.0,
    "dwell": 0.05,
    "comment": 5.0,
    "share": 2.118,
}
REPORT_SCHEMA_VERSION = "fusion-experiment-v1"
DEFAULT_K = 10


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """解析 CLI 参数。"""
    parser = argparse.ArgumentParser(description="比较几何融合与线性融合的列表级效果")
    parser.add_argument("--interactions", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--val-ratio", type=float, default=0.2)
    parser.add_argument("--max-train-rows", type=int, default=120_000)
    parser.add_argument("--max-val-rows", type=int, default=40_000)
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--batch-size", type=int, default=512)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument(
        "--seeds",
        default="42,7,2026",
        help="逗号分隔的随机种子；多 seed 才能区分稳定增益与训练噪声",
    )
    parser.add_argument("--k", type=int, default=DEFAULT_K)
    return parser.parse_args(argv)


def sha256_of(path: Path) -> str:
    """流式计算文件 sha256，避免把上百 MB 数据一次性读进内存。"""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _evenly_spaced(ids: np.ndarray, target: int) -> np.ndarray:
    """按时间顺序等距抽样，保留首尾与时间分布，避免随机抽样改变时间范围。"""
    if len(ids) <= target:
        return ids
    positions = np.linspace(0, len(ids) - 1, num=max(target, 1)).astype(int)
    return ids[np.unique(positions)]


def split_by_request(
    frame: pd.DataFrame,
    *,
    val_ratio: float,
    max_train_rows: int,
    max_val_rows: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict[str, Any]]:
    """按请求最大时间戳切分，并以整请求为单位等距抽样控制训练成本。

    Returns:
        ``(train_idx, val_idx, train_requests, val_requests, stats)``，索引指向传入 frame。

    Raises:
        ValueError: 缺少 ``request_id``——按用户+时间切会把同一请求拆到两段，必须显式失败。
    """
    if "request_id" not in frame.columns:
        raise ValueError("融合实验要求 request_id：缺少它无法保证同一请求不被拆到训练/验证两侧")
    request_ids = frame["request_id"].astype(str).to_numpy()
    timestamps = pd.to_numeric(frame["timestamp"], errors="raise").to_numpy()
    request_frame = (
        pd.DataFrame({"request_id": request_ids, "timestamp": timestamps})
        .groupby("request_id", sort=False)["timestamp"]
        .max()
        .sort_values(kind="stable")
    )
    ordered = request_frame.index.to_numpy()
    if len(ordered) < 3:
        raise ValueError(f"请求数只有 {len(ordered)}，至少需要 3 个才能切分")
    val_count = max(1, int(round(len(ordered) * val_ratio)))
    train_requests = ordered[:-val_count]
    val_requests = ordered[-val_count:]

    mean_rows = max(len(frame) / len(ordered), 1.0)
    train_target = max(1, int(max_train_rows / mean_rows))
    val_target = max(1, int(max_val_rows / mean_rows))
    train_requests = _evenly_spaced(train_requests, train_target)
    val_requests = _evenly_spaced(val_requests, val_target)

    train_mask = np.isin(request_ids, train_requests)
    val_mask = np.isin(request_ids, val_requests)
    if (train_mask & val_mask).any():
        raise RuntimeError("请求切分重叠，训练与验证必须互斥")
    train_idx = np.flatnonzero(train_mask)
    val_idx = np.flatnonzero(val_mask)
    stats = {
        "split_strategy": "request_id_time_based",
        "total_requests": int(len(ordered)),
        "train_requests": int(len(train_requests)),
        "validation_requests": int(len(val_requests)),
        "train_rows": int(len(train_idx)),
        "validation_rows": int(len(val_idx)),
        "train_timestamp_max": float(timestamps[train_idx].max()),
        "validation_timestamp_min": float(timestamps[val_idx].min()),
    }
    # Qilin 的 request_timestamp 是逐物品交互时间，同一请求内并不一致，请求之间也会在时间轴上
    # 交叠；因此不能用「训练段最大行时间 < 验证段最小行时间」判断泄漏。真正的不变量是
    # request_id 集合互斥：同一请求的全部曝光只会落在同一侧。
    if set(train_requests.tolist()) & set(val_requests.tolist()):
        raise RuntimeError("请求切分重叠，训练与验证必须互斥")
    stats["train_max_after_validation_min"] = bool(
        stats["train_timestamp_max"] > stats["validation_timestamp_min"]
    )
    return train_idx, val_idx, train_requests, val_requests, stats


def build_graded_relevance(frame: pd.DataFrame) -> pd.Series:
    """构造分级相关度：高成本动作权重更高，点击只作为弱信号。"""
    relevance = np.zeros(len(frame), dtype=np.float64)
    weights = {
        "ctr": 0.2,
        "like": 2.0,
        "collect": 3.0,
        "dwell": 1.0,
        "comment": 3.0,
        "share": 4.0,
    }
    for name, column in zip(EVENT_LABELS, OPTIONAL_INTERACTION_LABEL_COLUMNS):
        if column not in frame.columns:
            raise ValueError(f"缺少 {column}，无法构造分级相关度")
        relevance += weights[name] * frame[column].to_numpy(dtype=np.float64)
    return pd.Series(relevance, index=frame.index)


def fuse(mode: str, predictions: np.ndarray) -> np.ndarray:
    """按模式把 [N,6] 概率融合成排序分；两种模式都只使用模型预测，不偷看标签。"""
    clipped = np.clip(predictions, 0.0, 1.0)
    if mode == "geometric":
        scores = np.ones(len(clipped), dtype=np.float64)
        for index, name in enumerate(EVENT_LABELS):
            scores *= np.power(
                np.clip(clipped[:, index], 0.001, 0.99), GEOMETRIC_WEIGHTS[name]
            )
        return scores
    if mode == "linear":
        scores = np.zeros(len(clipped), dtype=np.float64)
        for index, name in enumerate(EVENT_LABELS):
            scores += LINEAR_WEIGHTS[name] * clipped[:, index]
        # 与后端一致：除以正权重总和压回 0~1 量纲，排序不变，只避免量纲差异影响其他环节。
        return scores / sum(LINEAR_WEIGHTS.values())
    if mode == "ctr_only":
        return clipped[:, 0].astype(np.float64)
    raise ValueError(f"未知融合模式: {mode}")


def slate_metrics_for_scores(
    frame: pd.DataFrame,
    scores: np.ndarray,
    *,
    label_column: str,
    k: int,
) -> dict[str, float]:
    """按 request_id 计算 NDCG@K、Recall@K 与覆盖率；全负请求跳过并计数。"""
    work = frame.loc[:, ["request_id", "note_id", label_column]].copy()
    work["_score"] = scores
    ndcgs: list[float] = []
    recalls: list[float] = []
    skipped = 0
    top_items: set[Any] = set()
    for _, group in work.groupby("request_id", sort=False):
        labels = group[label_column].to_numpy(dtype=np.float64)
        positives = float((labels > 0).sum())
        if positives <= 0:
            skipped += 1
            continue
        group_scores = group["_score"].to_numpy(dtype=np.float64)
        ndcgs.append(ndcg_at_k(labels, group_scores, k))
        order = np.argsort(-group_scores, kind="stable")[:k]
        recalls.append(float((labels[order] > 0).sum()) / positives)
        top_items.update(group["note_id"].to_numpy()[order].tolist())
    total_items = int(work["note_id"].nunique())
    return {
        f"ndcg@{k}": float(np.mean(ndcgs)) if ndcgs else 0.0,
        f"recall@{k}": float(np.mean(recalls)) if recalls else 0.0,
        f"coverage@{k}": float(len(top_items)) / total_items if total_items else 0.0,
        "scored_requests": len(ndcgs),
        "skipped_requests": skipped,
    }


def head_auc(predictions: np.ndarray, labels: np.ndarray) -> dict[str, float]:
    """逐目标 ROC AUC；单一类别时用 0.5 哨兵值，避免把「无法评估」写成 0。"""
    from sklearn.metrics import roc_auc_score

    metrics: dict[str, float] = {}
    for index, name in enumerate(EVENT_LABELS):
        try:
            value = float(roc_auc_score(labels[:, index], predictions[:, index]))
            metrics[f"auc_{name}"] = value if np.isfinite(value) else 0.5
        except ValueError:
            metrics[f"auc_{name}"] = 0.5
    metrics["auc_mean"] = float(np.mean(list(metrics.values())))
    return metrics


LABEL_SPECS = (
    ("ctr", "label_ctr"),
    ("like", "label_like"),
    ("collect", "label_collect"),
    ("dwell", "label_dwell"),
    ("comment", "label_comment"),
    ("share", "label_share"),
    ("graded", "relevance_graded"),
)
MODES = ("geometric", "linear", "ctr_only")


def train_and_evaluate(
    seed: int,
    args: argparse.Namespace,
    x,
    y,
    train_idx: np.ndarray,
    val_idx: np.ndarray,
    data: pd.DataFrame,
    feature_dim: int,
    device,
) -> dict[str, Any]:
    """训练一个 seed 的 DCN-V2，并在同一验证集上评估所有融合模式。"""
    torch.manual_seed(seed)
    np.random.seed(seed)
    train_loader = DataLoader(
        TensorDataset(x[train_idx], y[train_idx]),
        batch_size=args.batch_size,
        shuffle=True,
        generator=torch.Generator().manual_seed(seed),
    )
    val_loader = DataLoader(
        TensorDataset(x[val_idx], y[val_idx]),
        batch_size=args.batch_size,
        shuffle=False,
    )

    model = DCNV2(num_features=feature_dim, num_tasks=len(EVENT_LABELS)).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr)
    criterion = WeightedBCELoss(DCNV2_TASK_WEIGHTS)
    history: list[dict[str, float]] = []
    for epoch in range(args.epochs):
        loss = train_epoch(model, train_loader, optimizer, criterion, device)
        metrics = evaluate(model, val_loader, device)
        metrics["train_loss"] = float(loss)
        history.append(metrics)
        print(
            f"[seed {seed}] Epoch {epoch + 1}/{args.epochs} - 损失 {loss:.4f}, "
            f"平均 AUC {metrics['auc_mean']:.4f}"
        )

    model.eval()
    predictions = np.zeros((len(val_idx), len(EVENT_LABELS)), dtype=np.float64)
    with torch.no_grad():
        for start in range(0, len(val_idx), args.batch_size):
            chunk = val_idx[start : start + args.batch_size]
            predictions[start : start + len(chunk)] = (
                model(x[chunk].to(device)).cpu().numpy()
            )

    validation = data.iloc[val_idx].reset_index(drop=True)
    labels = y[val_idx].numpy()
    modes_metrics: dict[str, dict[str, dict[str, float]]] = {}
    for mode in MODES:
        scores = fuse(mode, predictions)
        modes_metrics[mode] = {
            name: slate_metrics_for_scores(
                validation, scores, label_column=column, k=args.k
            )
            for name, column in LABEL_SPECS
        }
    return {
        "seed": seed,
        "training": history,
        "head_auc": head_auc(predictions, labels),
        "label_positive_rates": {
            name: float(labels[:, index].mean())
            for index, name in enumerate(EVENT_LABELS)
        },
        "modes": modes_metrics,
    }


def main(argv: Sequence[str] | None = None) -> None:
    """加载数据、逐 seed 训练六目标模型、比较融合模式并写出 JSON 证据。"""
    args = parse_args(argv)
    if not HAS_TORCH:
        raise SystemExit("融合实验需要 torch，请先安装 torch")
    if args.val_ratio <= 0 or args.val_ratio >= 1:
        raise ValueError("--val-ratio 必须在 (0,1) 内")
    seeds = [int(item) for item in args.seeds.split(",") if item.strip()]
    if not seeds:
        raise ValueError("--seeds 至少需要一个整数")

    started = time.perf_counter()
    digest = sha256_of(args.interactions)
    frame = validate_interactions(
        pd.read_csv(args.interactions), min_rows=max(100, args.batch_size)
    )
    train_idx, val_idx, train_requests, val_requests, split_stats = split_by_request(
        frame,
        val_ratio=args.val_ratio,
        max_train_rows=args.max_train_rows,
        max_val_rows=args.max_val_rows,
    )
    print(
        f"请求切分：train={split_stats['train_rows']} 行 / "
        f"{split_stats['train_requests']} 请求，validation={split_stats['validation_rows']} 行 / "
        f"{split_stats['validation_requests']} 请求"
    )

    # 只保留抽样后的行再构造 500 维特征，避免整表 1.2M×500 张量撑爆内存。
    selected_positions = np.sort(np.concatenate([train_idx, val_idx]))
    selected = frame.iloc[selected_positions].reset_index(drop=True)
    request_ids = selected["request_id"].astype(str).to_numpy()
    train_idx = np.flatnonzero(np.isin(request_ids, train_requests))
    val_idx = np.flatnonzero(np.isin(request_ids, val_requests))
    split_stats["selected_rows"] = int(len(selected))

    x, y, feature_names, data = prepare_tensors(
        selected, feature_stats_source=selected.iloc[train_idx]
    )
    data = data.copy()
    data["relevance_graded"] = build_graded_relevance(data).to_numpy()
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    runs = {
        str(seed): train_and_evaluate(
            seed,
            args,
            x,
            y,
            train_idx,
            val_idx,
            data,
            len(feature_names),
            device,
        )
        for seed in seeds
    }

    ndcg_key = f"ndcg@{args.k}"
    aggregate: dict[str, dict[str, dict[str, Any]]] = {}
    for mode in MODES:
        aggregate[mode] = {}
        for name, _ in LABEL_SPECS:
            values = [
                runs[str(seed)]["modes"][mode][name][ndcg_key] for seed in seeds
            ]
            aggregate[mode][name] = {
                "ndcg_mean": float(np.mean(values)),
                "ndcg_std": float(np.std(values)),
                "per_seed": [float(value) for value in values],
            }
    deltas: dict[str, dict[str, Any]] = {}
    for name, _ in LABEL_SPECS:
        values = [
            runs[str(seed)]["modes"]["linear"][name][ndcg_key]
            - runs[str(seed)]["modes"]["geometric"][name][ndcg_key]
            for seed in seeds
        ]
        deltas[name] = {
            "mean": float(np.mean(values)),
            "std": float(np.std(values)),
            "per_seed": [float(value) for value in values],
        }
    best_mode = max(
        MODES, key=lambda mode: aggregate[mode]["graded"]["ndcg_mean"]
    )
    delta_text = "，".join(
        f"{name} {deltas[name]['mean']:+.4f}±{deltas[name]['std']:.4f}"
        for name, _ in LABEL_SPECS
    )
    findings = [
        f"linear - geometric（{len(seeds)} seeds，NDCG@{args.k} 均值±标准差）：{delta_text}",
        f"按分级相关度 NDCG@{args.k} 均值，最优融合模式是 {best_mode}",
        (
            "差异来自融合公式本身（同一模型输出、同一验证集）；"
            "但样本与训练预算有限，不能替代线上 A/B"
        ),
        (
            "分级相关度由点赞/收藏/评论/分享/停留加权构造，和线性权重存在相关性；"
            "因此 CTR 的独立指标与逐目标结果必须一起看"
        ),
        (
            "Qilin 的 request_timestamp 是逐物品交互时间，请求之间在行级时间轴上会交叠；"
            "本实验按 request_id 互斥切分，同一请求不会跨训练/验证两侧"
        ),
    ]
    report = {
        "schema_version": REPORT_SCHEMA_VERSION,
        "generated_at": pd.Timestamp.now(tz="UTC").isoformat(),
        "purpose": "比较几何融合与 X 式线性融合在真实曝光请求上的列表级效果",
        "dataset": {
            "path": str(args.interactions),
            "bytes": args.interactions.stat().st_size,
            "sha256": digest,
            "rows": int(len(frame)),
            "requests": int(frame["request_id"].nunique()),
        },
        "config": {
            "seeds": seeds,
            "epochs": args.epochs,
            "batch_size": args.batch_size,
            "lr": args.lr,
            "k": args.k,
            "max_train_rows": args.max_train_rows,
            "max_val_rows": args.max_val_rows,
            "geometric_weights": GEOMETRIC_WEIGHTS,
            "linear_weights": LINEAR_WEIGHTS,
            "feature_dim": len(feature_names),
            "task_weights": DCNV2_TASK_WEIGHTS,
        },
        "split": split_stats,
        "runs": runs,
        "aggregate": aggregate,
        "deltas": deltas,
        "best_mode_by_graded_ndcg": best_mode,
        "findings": findings,
        "runtime_seconds": float(time.perf_counter() - started),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"证据写到 {args.output}")
    print("\n".join(findings))


if __name__ == "__main__":
    main()
