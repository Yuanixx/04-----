#!/usr/bin/env python3
"""A/B 实验曝光归因、SRM 校验与转化率显著性分析。

为什么需要它：实验桶分配只在 Redis 里，若不把曝光落到带 ``experiment``/``variant``
的事实表，就无法回答“这个策略到底带来了多少提升”，也无法发现分流器故障（SRM，
Sample Ratio Mismatch）。本脚本消费曝光级事实行（与 ``canonical-v1`` 交互契约同构，
额外要求实验列），输出可归档的显著性报告与发布门禁退出码。

统计口径：
- SRM：以实验声明的流量配比为期望，做卡方拟合优度检验；``p < alpha`` 视为分流异常。
- 转化率：两比例 z 检验（Wald 方差），给出绝对差、相对提升与差值的正态近似置信区间。
- 单臂转化率区间：Wilson 得分区间，小样本下比 Wald 更稳。
- 样本量不足 ``--min-exposures`` 的组只报数字不参与结论，避免小样本噪声当结论。

依赖只用标准库（卡方尾概率与正态分布都自带实现），保证在仅有纯净 Python 的环境
也能复现；输出结构与浮点舍入固定，同一输入逐字节一致。

运行示例::

    python ml/scripts/ab_analysis.py \\
        --input exposures.jsonl --metric label_ctr \\
        --baseline control --min-exposures 1000 --fail-on-srm \\
        --output ab_report.json
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

SCHEMA_VERSION = "ab-analysis-v1"

# 实验列与身份列缺一不可：没有它们就无法归因，也无法按用户去重。
REQUIRED_COLUMNS = ("experiment", "variant", "user_id")

# 与 baseline_data.EVENT_LABELS 一致的六目标标签列，作为默认可分析指标。
METRIC_COLUMNS = (
    "label_ctr",
    "label_like",
    "label_collect",
    "label_dwell",
    "label_comment",
    "label_share",
)
DEFAULT_METRIC = "label_ctr"
DEFAULT_MIN_EXPOSURES = 100
DEFAULT_ALPHA = 0.05

_EPS = 1e-12
_MAX_ITER = 500


# --- 数值工具：卡方尾概率与正态分布（纯标准库，跨环境确定） ---


def _gamma_p_series(shape: float, x: float) -> float:
    """下不完全伽马函数 P(a,x) 的级数展开，适用于 x < a+1。"""
    term = 1.0 / shape
    total = term
    ap = shape
    for _ in range(_MAX_ITER):
        ap += 1.0
        term *= x / ap
        total += term
        if abs(term) < abs(total) * _EPS:
            break
    return total * math.exp(-x + shape * math.log(x) - math.lgamma(shape))


def _gamma_q_continued_fraction(shape: float, x: float) -> float:
    """上不完全伽马函数 Q(a,x) 的连分式，适用于 x >= a+1。"""
    tiny = 1e-300
    b = x + 1.0 - shape
    c = 1.0 / tiny
    d = 1.0 / b
    h = d
    for index in range(1, _MAX_ITER + 1):
        an = -index * (index - shape)
        b += 2.0
        d = an * d + b
        if abs(d) < tiny:
            d = tiny
        c = b + an / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < _EPS:
            break
    return h * math.exp(-x + shape * math.log(x) - math.lgamma(shape))


def chi_square_survival(value: float, degrees_of_freedom: int) -> float:
    """卡方分布尾概率 ``P(X >= value)``。

    Args:
        value: 卡方统计量。
        degrees_of_freedom: 自由度，必须为正。

    Returns:
        float: 尾概率，落在 [0,1]。

    Raises:
        ValueError: 自由度为非正数。

    Note:
        采用正则化不完全伽马函数的级数/连分式两段实现，避免引入 scipy 依赖；
        精度足以判定 SRM（阈值量级 1e-3）。
    """
    if degrees_of_freedom <= 0:
        raise ValueError("degrees_of_freedom 必须为正")
    if value <= 0.0:
        return 1.0
    shape = degrees_of_freedom / 2.0
    half = value / 2.0
    if half < shape + 1.0:
        return 1.0 - _gamma_p_series(shape, half)
    return _gamma_q_continued_fraction(shape, half)


def normal_survival_two_sided(z_value: float) -> float:
    """标准正态双侧尾概率 ``2 * P(Z >= |z|)``。"""
    return math.erfc(abs(z_value) / math.sqrt(2.0))


def wilson_interval(
    successes: float, trials: float, z_value: float = 1.959963984540054
) -> tuple[float, float]:
    """Wilson 得分区间；``trials<=0`` 时返回 ``(0, 0)`` 表示无可判定信息。"""
    trials = float(trials)
    if trials <= 0.0:
        return 0.0, 0.0
    successes = min(max(float(successes), 0.0), trials)
    rate = successes / trials
    denominator = 1.0 + z_value * z_value / trials
    center = (rate + z_value * z_value / (2.0 * trials)) / denominator
    margin = (
        z_value
        * math.sqrt(rate * (1.0 - rate) / trials + z_value * z_value / (4.0 * trials * trials))
        / denominator
    )
    return max(0.0, center - margin), min(1.0, center + margin)


# --- 结果数据类 ---


@dataclass(frozen=True)
class VariantStats:
    """单个实验组的曝光规模与转化率（附 Wilson 区间）。"""

    variant: str
    exposures: int
    users: int
    conversions: float
    rate: float
    ci_low: float
    ci_high: float


@dataclass(frozen=True)
class SrmResult:
    """分流比例校验结果；``expected`` 由声明配比换算成与观测同量级。"""

    passed: bool
    chi_square: float
    p_value: float
    degrees_of_freedom: int
    observed: tuple[int, ...]
    expected: tuple[float, ...]
    shares: tuple[float, ...]


@dataclass(frozen=True)
class ComparisonResult:
    """两个实验组的转化率差异检验。"""

    baseline: str
    treatment: str
    absolute_lift: float
    relative_lift: float
    z_stat: float
    p_value: float
    ci_low: float
    ci_high: float
    significant: bool


# --- 输入读取与清洗 ---


def load_rows(path: Path) -> list[dict[str, Any]]:
    """读取曝光事实文件，支持 ``.jsonl``/``.json``/``.csv`` 三种格式。

    Args:
        path: 输入文件路径。

    Returns:
        list: 每行一个 dict；空行与 BOM 被忽略。

    Raises:
        ValueError: 文件为空、扩展名不支持或 JSON 结构非法。
    """
    if not path.is_file():
        raise ValueError(f"{path} 不存在")
    suffix = path.suffix.lower()
    if suffix == ".jsonl":
        rows: list[dict[str, Any]] = []
        with path.open("r", encoding="utf-8-sig") as handle:
            for line_number, line in enumerate(handle, start=1):
                line = line.strip()
                if not line:
                    continue
                payload = json.loads(line)
                if not isinstance(payload, dict):
                    raise ValueError(f"{path}:{line_number} 不是 JSON 对象")
                rows.append(payload)
    elif suffix == ".json":
        payload = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(payload, dict):
            payload = payload.get("rows")
        if not isinstance(payload, list) or not payload:
            raise ValueError(f"{path} 需要非空的 rows 数组")
        rows = [dict(item) for item in payload if isinstance(item, dict)]
    elif suffix == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as handle:
            rows = [dict(item) for item in csv.DictReader(handle)]
    else:
        raise ValueError(f"{path} 扩展名需为 .jsonl/.json/.csv")
    if not rows:
        raise ValueError(f"{path} 没有曝光行")
    return rows


def _text(value: Any) -> str:
    """把单元格规范成去空白字符串；``None`` 视为空串。"""
    return "" if value is None else str(value).strip()


def _number(value: Any) -> float:
    """容错解析数值；空、非数字与 NaN 一律记 0。"""
    if value is None or value == "":
        return 0.0
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return 0.0
    return 0.0 if math.isnan(parsed) or math.isinf(parsed) else parsed


def prepare_rows(
    rows: Sequence[Mapping[str, Any]], metric: str
) -> list[dict[str, Any]]:
    """校验必需列、丢弃无身份行，并对完全重复的曝光事件去重。

    Args:
        rows: 原始行。
        metric: 指标列名（``label_ctr`` 等）。

    Returns:
        list: 规范化后的行，含 ``experiment``/``variant``/``user_id``/``metric_value``。

    Raises:
        ValueError: 缺少必需列、指标列不存在，或清洗后没有任何可用行。

    Note:
        去重键是 ``experiment|variant|user_id|note_id|timestamp``：重跑同一段导出时
        不会把同一曝光算两次，但同一用户对同一笔记在不同时刻的多次曝光仍然保留，
        因为它们代表不同次曝光。
    """
    if not rows:
        raise ValueError("没有曝光行")
    available = set(rows[0].keys())
    for column in REQUIRED_COLUMNS:
        if column not in available:
            raise ValueError(f"缺少必需列 {column}")
    if metric not in available:
        raise ValueError(
            f"缺少指标列 {metric}，可用指标：{[name for name in METRIC_COLUMNS if name in available]}"
        )

    seen: set[tuple[str, str, str, str, str]] = set()
    prepared: list[dict[str, Any]] = []
    for row in rows:
        experiment = _text(row.get("experiment"))
        variant = _text(row.get("variant"))
        user_id = _text(row.get("user_id"))
        if not experiment or not variant or not user_id:
            continue
        key = (
            experiment,
            variant,
            user_id,
            _text(row.get("note_id")),
            _text(row.get("timestamp")),
        )
        if key in seen:
            continue
        seen.add(key)
        prepared.append(
            {
                "experiment": experiment,
                "variant": variant,
                "user_id": user_id,
                "metric_value": _number(row.get(metric)),
            }
        )
    if not prepared:
        raise ValueError("清洗后没有可分析的曝光行（检查 identity 列是否为空）")
    return prepared


# --- 统计计算 ---


def variant_stats(
    rows: Sequence[Mapping[str, Any]], z_value: float = 1.959963984540054
) -> list[VariantStats]:
    """按变体聚合曝光量、去重用户数、转化数与 Wilson 区间，按变体名升序返回。"""
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        variant = str(row["variant"])
        bucket = buckets.setdefault(
            variant, {"exposures": 0, "conversions": 0.0, "users": set()}
        )
        bucket["exposures"] += 1
        # 指标按“是否转化”口径使用：非零即算一次转化。
        if float(row["metric_value"]) > 0.0:
            bucket["conversions"] += 1.0
        bucket["users"].add(str(row["user_id"]))

    stats: list[VariantStats] = []
    for variant in sorted(buckets):
        bucket = buckets[variant]
        exposures = int(bucket["exposures"])
        conversions = float(bucket["conversions"])
        low, high = wilson_interval(conversions, exposures, z_value)
        stats.append(
            VariantStats(
                variant=variant,
                exposures=exposures,
                users=len(bucket["users"]),
                conversions=conversions,
                rate=conversions / exposures if exposures else 0.0,
                ci_low=low,
                ci_high=high,
            )
        )
    return stats


def srm_check(
    stats: Sequence[VariantStats],
    expected_shares: Mapping[str, float] | None = None,
) -> SrmResult:
    """卡方拟合优度检验观测曝光量是否符合声明配比。

    Args:
        stats: 各组曝光统计。
        expected_shares: 变体→期望占比；缺省时按均分处理（``None`` 表示未声明配比）。

    Returns:
        SrmResult: 卡方统计量、尾概率与是否通过。

    Note:
        单组实验无法判定分流，直接判通过；期望占比缺失的变体按 0 处理，
        并在归一化时保证总占比为 1。
    """
    if len(stats) <= 1:
        return SrmResult(
            passed=True,
            chi_square=0.0,
            p_value=1.0,
            degrees_of_freedom=0,
            observed=tuple(item.exposures for item in stats),
            expected=tuple(float(item.exposures) for item in stats),
            shares=tuple(1.0 for _ in stats),
        )

    total = sum(item.exposures for item in stats)
    if total <= 0:
        return SrmResult(True, 0.0, 1.0, len(stats) - 1, (), (), ())

    if expected_shares is None:
        shares = [1.0 / len(stats)] * len(stats)
    else:
        raw = [max(0.0, float(expected_shares.get(item.variant, 0.0))) for item in stats]
        summary = sum(raw)
        # 声明占比全为 0 时退回均分，避免除零把结论变成“必然 SRM”。
        shares = [1.0 / len(stats)] * len(stats) if summary <= 0.0 else [
            value / summary for value in raw
        ]

    observed = [item.exposures for item in stats]
    expected = [share * total for share in shares]
    chi_square = 0.0
    for observed_value, expected_value in zip(observed, expected):
        if expected_value <= 0.0:
            continue
        chi_square += (observed_value - expected_value) ** 2 / expected_value
    degrees_of_freedom = len(stats) - 1
    p_value = chi_square_survival(chi_square, degrees_of_freedom)
    return SrmResult(
        passed=True,  # 由调用方结合 alpha 决定，避免这里隐式藏阈值
        chi_square=chi_square,
        p_value=p_value,
        degrees_of_freedom=degrees_of_freedom,
        observed=tuple(observed),
        expected=tuple(expected),
        shares=tuple(shares),
    )


def two_proportion_test(
    baseline: VariantStats,
    treatment: VariantStats,
    *,
    alpha: float = DEFAULT_ALPHA,
    min_exposures: int = DEFAULT_MIN_EXPOSURES,
) -> ComparisonResult:
    """两比例 z 检验 + 绝对差置信区间。

    Args:
        baseline: 对照组统计。
        treatment: 实验组统计。
        alpha: 显著性水平，决定置信区间与 ``significant`` 判定。
        min_exposures: 两组各自的最小曝光量门槛。

    Returns:
        ComparisonResult: 绝对/相对提升、z 值、双侧 p 值、差值区间与显著性。

    Note:
        样本不足时 ``significant`` 恒为 False（不够量不给结论），但数值照常输出。
        方差用合并比例估计；两组任一为零曝光时统计量记 0、p 值记 1。
    """
    n_a, n_b = baseline.exposures, treatment.exposures
    p_a = baseline.rate
    p_b = treatment.rate
    absolute = p_b - p_a
    relative = absolute / p_a if p_a > 0.0 else 0.0

    if n_a <= 0 or n_b <= 0:
        return ComparisonResult(
            baseline=baseline.variant,
            treatment=treatment.variant,
            absolute_lift=absolute,
            relative_lift=relative,
            z_stat=0.0,
            p_value=1.0,
            ci_low=0.0,
            ci_high=0.0,
            significant=False,
        )

    pooled = (baseline.conversions + treatment.conversions) / (n_a + n_b)
    pooled_variance = pooled * (1.0 - pooled) * (1.0 / n_a + 1.0 / n_b)
    if pooled_variance <= 0.0:
        z_stat = 0.0
        p_value = 1.0
    else:
        z_stat = absolute / math.sqrt(pooled_variance)
        p_value = normal_survival_two_sided(z_stat)

    # 差值区间用非合并方差（两组方差独立），与 z 检验的分母刻意区分。
    standard_error = math.sqrt(p_a * (1.0 - p_a) / n_a + p_b * (1.0 - p_b) / n_b)
    z_critical = _z_critical(alpha)
    return ComparisonResult(
        baseline=baseline.variant,
        treatment=treatment.variant,
        absolute_lift=absolute,
        relative_lift=relative,
        z_stat=z_stat,
        p_value=p_value,
        ci_low=absolute - z_critical * standard_error,
        ci_high=absolute + z_critical * standard_error,
        significant=(
            p_value < alpha
            and abs(absolute) > 0.0
            and n_a >= min_exposures
            and n_b >= min_exposures
        ),
    )


def _z_critical(alpha: float) -> float:
    """双侧 alpha 对应的正态临界值，用 erfc 反解的二分查找（无需 scipy）。"""
    if not 0.0 < alpha < 1.0:
        raise ValueError("alpha 需在 (0,1) 区间")
    target = alpha
    low, high = 0.0, 10.0
    for _ in range(200):
        mid = (low + high) / 2.0
        if normal_survival_two_sided(mid) > target:
            low = mid
        else:
            high = mid
    return (low + high) / 2.0


def _round(value: float, digits: int = 6) -> float:
    """统一舍入，保证同一输入的 JSON 输出稳定。"""
    return round(float(value), digits)


def analyze_experiment(
    experiment: str,
    rows: Sequence[Mapping[str, Any]],
    *,
    metric: str,
    baseline: str | None = None,
    expected_shares: Mapping[str, float] | None = None,
    alpha: float = DEFAULT_ALPHA,
    min_exposures: int = DEFAULT_MIN_EXPOSURES,
) -> dict[str, Any]:
    """对单个实验生成完整报告：分组统计 → SRM → 与对照组的两两比较 → 结论。

    Args:
        experiment: 实验标识。
        rows: 该实验的曝光行（已清洗）。
        metric: 指标列名。
        baseline: 对照组变体名；缺省取曝光量最大的变体。
        expected_shares: 声明配比。
        alpha: 显著性水平。
        min_exposures: 最小曝光量门槛。

    Returns:
        dict: 含 schema、变体统计、SRM、比较结果、warnings 与 decision。

    Note:
        decision 口径：SRM 违反 → ``fail``；样本不足 → ``warn``；其余 ``pass``。
    """
    stats = variant_stats(rows)
    if not stats:
        raise ValueError(f"实验 {experiment} 没有可用曝光")

    # 未显式指定对照组时取曝光量最大的变体；曝光量并列时按变体名升序取第一个，
    # 保证同一份数据每次选出的对照组相同（不依赖输入行顺序）。
    baseline_variant = baseline or sorted(
        stats, key=lambda item: (-item.exposures, item.variant)
    )[0].variant
    known = {item.variant for item in stats}
    if baseline_variant not in known:
        raise ValueError(
            f"实验 {experiment} 的对照组 {baseline_variant} 不在变体集合 {sorted(known)} 中"
        )

    srm = srm_check(stats, expected_shares)
    srm_failed = (
        srm.degrees_of_freedom > 0 and expected_shares is not None and srm.p_value < alpha
    )

    baseline_stats = next(item for item in stats if item.variant == baseline_variant)
    comparisons: list[dict[str, Any]] = []
    for item in stats:
        if item.variant == baseline_variant:
            continue
        result = two_proportion_test(
            baseline_stats, item, alpha=alpha, min_exposures=min_exposures
        )
        comparisons.append(
            {
                "baseline": result.baseline,
                "treatment": result.treatment,
                "absolute_lift": _round(result.absolute_lift),
                "relative_lift": _round(result.relative_lift),
                "z_stat": _round(result.z_stat, 4),
                "p_value": _round(result.p_value),
                "ci_low": _round(result.ci_low),
                "ci_high": _round(result.ci_high),
                "significant": result.significant,
            }
        )

    warnings: list[str] = []
    if srm_failed:
        warnings.append(
            f"SRM 校验未通过（chi2={_round(srm.chi_square, 4)}, p={_round(srm.p_value)}），分流器可能故障"
        )
    underpowered = [item.variant for item in stats if item.exposures < min_exposures]
    if underpowered:
        warnings.append(
            f"样本量不足 {min_exposures} 的变体：{sorted(underpowered)}，结论仅供参考"
        )
    significant_treatments = [
        item["treatment"] for item in comparisons if item["significant"]
    ]

    decision = "fail" if srm_failed else ("warn" if underpowered else "pass")
    return {
        "experiment": experiment,
        "metric": metric,
        "baseline": baseline_variant,
        "alpha": alpha,
        "min_exposures": min_exposures,
        "samples": {"exposures": sum(item.exposures for item in stats)},
        "variants": [
            {
                "variant": item.variant,
                "exposures": item.exposures,
                "users": item.users,
                "conversions": _round(item.conversions),
                "rate": _round(item.rate),
                "ci_low": _round(item.ci_low),
                "ci_high": _round(item.ci_high),
            }
            for item in stats
        ],
        "srm": {
            "applicable": expected_shares is not None and srm.degrees_of_freedom > 0,
            "passed": not srm_failed,
            "chi_square": _round(srm.chi_square, 4),
            "p_value": _round(srm.p_value),
            "degrees_of_freedom": srm.degrees_of_freedom,
            "observed": list(srm.observed),
            "expected": [_round(value, 4) for value in srm.expected],
            "shares": [_round(value, 6) for value in srm.shares],
        },
        "comparisons": comparisons,
        "significant_treatments": sorted(significant_treatments),
        "warnings": warnings,
        "decision": decision,
    }


def build_report(
    rows: Sequence[Mapping[str, Any]],
    *,
    metric: str = DEFAULT_METRIC,
    baseline: str | None = None,
    expected_shares: Mapping[str, Mapping[str, float]] | None = None,
    alpha: float = DEFAULT_ALPHA,
    min_exposures: int = DEFAULT_MIN_EXPOSURES,
) -> dict[str, Any]:
    """对输入曝光行按实验分组，逐个生成报告并汇总总体结论。

    Args:
        rows: 原始曝光行。
        metric: 指标列名。
        baseline: 对照组变体名（对所有实验生效）。
        expected_shares: ``实验 → {变体: 占比}``；未列出的实验不做 SRM 判定。
        alpha: 显著性水平。
        min_exposures: 最小曝光量门槛。

    Returns:
        dict: ``schema``/``metric``/``experiments``/``decision``。

    Raises:
        ValueError: 输入为空、缺少必需列或指标列不存在。
    """
    prepared = prepare_rows(rows, metric)
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in prepared:
        grouped.setdefault(str(row["experiment"]), []).append(row)

    experiments = [
        analyze_experiment(
            experiment,
            grouped[experiment],
            metric=metric,
            baseline=baseline,
            expected_shares=(expected_shares or {}).get(experiment),
            alpha=alpha,
            min_exposures=min_exposures,
        )
        for experiment in sorted(grouped)
    ]

    decisions = [item["decision"] for item in experiments]
    decision = (
        "fail" if "fail" in decisions else "warn" if "warn" in decisions else "pass"
    )
    return {
        "schema": SCHEMA_VERSION,
        "metric": metric,
        "alpha": alpha,
        "min_exposures": min_exposures,
        "experiments": experiments,
        "summary": {
            "experiments": len(experiments),
            "exposures": sum(item["samples"]["exposures"] for item in experiments),
            "srm_failures": [
                item["experiment"] for item in experiments if item["decision"] == "fail"
            ],
            "warnings": [
                f"{item['experiment']}: {warning}"
                for item in experiments
                for warning in item["warnings"]
            ],
        },
        "decision": decision,
    }


def _parse_shares(values: Sequence[str]) -> dict[str, dict[str, float]]:
    """解析 ``--expected-share experiment:variant=share`` 形式的声明配比。"""
    parsed: dict[str, dict[str, float]] = {}
    for raw in values:
        try:
            experiment, rest = raw.split(":", 1)
            variant, share = rest.split("=", 1)
            parsed.setdefault(experiment.strip(), {})[variant.strip()] = float(share)
        except ValueError as error:
            raise ValueError(
                f"--expected-share 需形如 experiment:variant=0.5，收到 {raw}"
            ) from error
    return parsed


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="A/B 实验曝光归因与显著性分析")
    parser.add_argument("--input", type=Path, required=True, help="曝光事实文件")
    parser.add_argument(
        "--metric", default=DEFAULT_METRIC, help=f"指标列，默认 {DEFAULT_METRIC}"
    )
    parser.add_argument("--baseline", default=None, help="对照组变体名")
    parser.add_argument(
        "--expected-share",
        action="append",
        default=[],
        help="声明配比，可重复：experiment:variant=0.5",
    )
    parser.add_argument("--alpha", type=float, default=DEFAULT_ALPHA, help="显著性水平")
    parser.add_argument(
        "--min-exposures",
        type=int,
        default=DEFAULT_MIN_EXPOSURES,
        help="单组最小曝光量",
    )
    parser.add_argument("--output", type=Path, default=None, help="报告输出路径")
    parser.add_argument(
        "--fail-on-srm",
        action="store_true",
        help="SRM 未通过时以非零码退出（实验发布门禁用法）",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：读取曝光文件、生成报告并返回门禁退出码。"""
    args = parse_args(argv)
    rows = load_rows(args.input)
    report = build_report(
        rows,
        metric=args.metric,
        baseline=args.baseline,
        expected_shares=_parse_shares(args.expected_share),
        alpha=args.alpha,
        min_exposures=args.min_exposures,
    )
    payload = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(payload, encoding="utf-8")
        print(f"ab report written to {args.output}: decision={report['decision']}")
    else:
        sys.stdout.write(payload)

    if args.fail_on_srm and report["decision"] == "fail":
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
