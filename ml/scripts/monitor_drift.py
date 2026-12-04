#!/usr/bin/env python3
"""特征与标签漂移监控：对比基线样本与当前样本，输出可归档的漂移报告。

为什么需要它：模型上线后最危险的不是准确率下降，而是输入分布悄悄漂移
（用户结构、内容供给、埋点口径变化）。本脚本对每个特征计算 PSI（Population
Stability Index）与缺失率变化，对每个标签计算正例率变化，给出 pass/warn/fail
三档结论，供 CI 与发布门禁消费。

判定口径（业界常用阈值，可按业务调整）：
- PSI < 0.1 稳定；0.1 ≤ PSI < 0.25 需要关注；PSI ≥ 0.25 视为显著漂移；
- 任一特征缺失率上升超过 ``--max-missing-jump`` 或 PSI 达到显著阈值即 fail；
- 标签正例率相对变化超过 ``--max-label-shift`` 记 warn。

输入与 ``pit_join.py`` 输出兼容；也接受任意含 ``features``/``labels`` 的 JSONL。
输出结构固定、浮点统一 6 位舍入，同一输入输出逐字节一致。

运行示例::

    python ml/scripts/monitor_drift.py \\
        --baseline baseline_samples.jsonl --current current_samples.jsonl \\
        --out drift_report.json --bins 10
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.baseline_data import EVENT_LABELS, COARSE_FEATURE_NAMES  # noqa: E402

SCHEMA_VERSION = "drift-report-v1"
DEFAULT_BINS = 10
PSI_STABLE = 0.1
PSI_DRIFT = 0.25
DEFAULT_MAX_MISSING_JUMP = 0.05
DEFAULT_MAX_LABEL_SHIFT = 0.2


def load_samples(path: Path) -> tuple[list[list[float]], list[list[float]]]:
    """读取样本文件，返回特征矩阵与标签矩阵。

    Args:
        path: JSONL 路径，每行含 ``features`` 与可选 ``labels``。

    Returns:
        tuple: ``(features, labels)``；labels 缺失时以全 0 补齐。

    Raises:
        ValueError: 文件为空、维度不一致或标签非法。
    """
    features: list[list[float]] = []
    labels: list[list[float]] = []
    dim: int | None = None
    with path.open("r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            vector = row.get("features")
            if not isinstance(vector, list) or not vector:
                raise ValueError(f"{path} 存在缺少 features 的样本")
            if dim is None:
                dim = len(vector)
            elif len(vector) != dim:
                raise ValueError(f"{path} 特征维度不一致")
            features.append([float(value) for value in vector])
            raw_labels = row.get("labels") or {}
            labels.append(
                [float(raw_labels.get(name, 0)) for name in EVENT_LABELS]
            )
    if not features:
        raise ValueError(f"{path} 没有可用样本")
    return features, labels


def _histogram(values: Sequence[float], edges: Sequence[float]) -> list[float]:
    """把值域切到固定分箱，返回各箱占比（空箱记 0，防零概率）。"""
    counts = [0] * (len(edges) + 1)
    for value in values:
        placed = False
        for index, edge in enumerate(edges):
            if value <= edge:
                counts[index] += 1
                placed = True
                break
        if not placed:
            counts[-1] += 1
    total = sum(counts) or 1
    return [count / total for count in counts]


def population_stability_index(
    baseline: Sequence[float], current: Sequence[float], bins: int = DEFAULT_BINS
) -> float:
    """计算单个特征的 PSI；分箱边界取自基线分位数，避免用未来数据定界。

    Args:
        baseline: 基线样本的该特征值。
        current: 当前样本的该特征值。
        bins: 分箱数，至少 2。

    Returns:
        float: PSI 值；任一侧为空时返回 0（无法判定，交由缺失率门禁处理）。

    Note:
        使用 1e-6 平滑避免 log(0)；分位数用确定性排序取位，不依赖 numpy 版本。
    """
    if bins < 2:
        raise ValueError("bins 至少为 2")
    if not baseline or not current:
        return 0.0
    ordered = sorted(baseline)
    edges: list[float] = []
    for index in range(1, bins):
        position = int(round(index * (len(ordered) - 1) / bins))
        edges.append(ordered[position])
    edges = sorted(set(edges))
    base_hist = _histogram(baseline, edges)
    current_hist = _histogram(current, edges)
    psi = 0.0
    for base_share, current_share in zip(base_hist, current_hist):
        base_value = max(base_share, 1e-6)
        current_value = max(current_share, 1e-6)
        psi += (current_value - base_value) * math.log(current_value / base_value)
    return psi


def _column(matrix: Sequence[Sequence[float]], index: int) -> list[float]:
    """取矩阵某一列，越界补 0，容忍不同版本样本的维度差异。"""
    return [row[index] if index < len(row) else 0.0 for row in matrix]


def build_report(
    baseline_features: Sequence[Sequence[float]],
    baseline_labels: Sequence[Sequence[float]],
    current_features: Sequence[Sequence[float]],
    current_labels: Sequence[Sequence[float]],
    *,
    bins: int = DEFAULT_BINS,
    max_missing_jump: float = DEFAULT_MAX_MISSING_JUMP,
    max_label_shift: float = DEFAULT_MAX_LABEL_SHIFT,
) -> dict[str, Any]:
    """生成漂移报告：逐特征 PSI/缺失率、逐标签正例率与总体结论。

    Args:
        baseline_features: 基线特征矩阵。
        baseline_labels: 基线标签矩阵（EVENT_LABELS 顺序）。
        current_features: 当前特征矩阵。
        current_labels: 当前标签矩阵。
        bins: PSI 分箱数。
        max_missing_jump: 允许的缺失率最大上升幅度。
        max_label_shift: 允许的标签正例率相对变化。

    Returns:
        dict: 含 schema、样本量、逐特征/逐标签指标与 ``decision``
        （``pass``/``warn``/``fail``）。

    Note:
        纯内存计算；``decision`` 只由显式阈值决定，不做隐式兜底。
    """
    dim = max(len(baseline_features[0]), len(current_features[0]))
    feature_names = [
        COARSE_FEATURE_NAMES[index] if index < len(COARSE_FEATURE_NAMES) else f"f{index}"
        for index in range(dim)
    ]

    features_report: list[dict[str, Any]] = []
    worst_psi = 0.0
    missing_failures: list[str] = []
    drift_features: list[str] = []
    for index, name in enumerate(feature_names):
        base_values = _column(baseline_features, index)
        current_values = _column(current_features, index)
        base_missing = sum(1 for value in base_values if value == 0.0) / len(base_values)
        current_missing = sum(1 for value in current_values if value == 0.0) / len(
            current_values
        )
        psi = population_stability_index(base_values, current_values, bins)
        worst_psi = max(worst_psi, psi)
        if psi >= PSI_DRIFT:
            drift_features.append(name)
        if current_missing - base_missing > max_missing_jump:
            missing_failures.append(name)
        features_report.append(
            {
                "name": name,
                "psi": round(psi, 6),
                "baseline_missing_rate": round(base_missing, 6),
                "current_missing_rate": round(current_missing, 6),
                "status": (
                    "drift" if psi >= PSI_DRIFT else "watch" if psi >= PSI_STABLE else "stable"
                ),
            }
        )

    labels_report: list[dict[str, Any]] = []
    label_warnings: list[str] = []
    for index, name in enumerate(EVENT_LABELS):
        base_rate = sum(row[index] for row in baseline_labels) / len(baseline_labels)
        current_rate = sum(row[index] for row in current_labels) / len(current_labels)
        relative = abs(current_rate - base_rate) / base_rate if base_rate > 0 else 0.0
        if relative > max_label_shift:
            label_warnings.append(name)
        labels_report.append(
            {
                "name": name,
                "baseline_rate": round(base_rate, 6),
                "current_rate": round(current_rate, 6),
                "relative_shift": round(relative, 6),
            }
        )

    if drift_features or missing_failures:
        decision = "fail"
    elif label_warnings:
        decision = "warn"
    else:
        decision = "pass"

    return {
        "schema": SCHEMA_VERSION,
        "samples": {"baseline": len(baseline_features), "current": len(current_features)},
        "thresholds": {
            "psi_stable": PSI_STABLE,
            "psi_drift": PSI_DRIFT,
            "max_missing_jump": max_missing_jump,
            "max_label_shift": max_label_shift,
        },
        "features": features_report,
        "labels": labels_report,
        "summary": {
            "worst_psi": round(worst_psi, 6),
            "drift_features": drift_features,
            "missing_rate_failures": missing_failures,
            "label_warnings": label_warnings,
        },
        "decision": decision,
    }


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="特征与标签漂移监控")
    parser.add_argument("--baseline", type=Path, required=True, help="基线样本 JSONL")
    parser.add_argument("--current", type=Path, required=True, help="当前样本 JSONL")
    parser.add_argument("--out", type=Path, required=True, help="报告输出路径")
    parser.add_argument("--bins", type=int, default=DEFAULT_BINS, help="PSI 分箱数")
    parser.add_argument(
        "--max-missing-jump",
        type=float,
        default=DEFAULT_MAX_MISSING_JUMP,
        help="允许的缺失率上升幅度",
    )
    parser.add_argument(
        "--max-label-shift",
        type=float,
        default=DEFAULT_MAX_LABEL_SHIFT,
        help="允许的标签正例率相对变化",
    )
    parser.add_argument(
        "--fail-on-drift",
        action="store_true",
        help="decision=fail 时以非零码退出（发布门禁用法）",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：读取两份样本、生成报告并按需返回门禁退出码。"""
    args = parse_args(argv)
    baseline_features, baseline_labels = load_samples(args.baseline)
    current_features, current_labels = load_samples(args.current)
    report = build_report(
        baseline_features,
        baseline_labels,
        current_features,
        current_labels,
        bins=args.bins,
        max_missing_jump=args.max_missing_jump,
        max_label_shift=args.max_label_shift,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    summary = report["summary"]
    print(
        f"drift report written to {args.out}: decision={report['decision']} "
        f"worst_psi={summary['worst_psi']} drift={summary['drift_features']}"
    )
    if args.fail_on_drift and report["decision"] == "fail":
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
