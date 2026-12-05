#!/usr/bin/env python3
"""线上 canary 的自动回滚决策与执行：指标劣化即把实验流量收回对照组。

为什么需要它：``shadow_canary.py`` 只在离线 PIT 样本上决定「能不能晋级」，
晋级之后线上 canary 一旦表现变差，目前只能靠人盯盘手动改实验配置。本脚本把
这段判断变成可重复执行的机器决策：

1. 读一份按桶聚合的指标快照（control 与 candidate 各自的曝光、点击、停留、点赞率）；
2. 按固定阈值 + 双比例 z 检验判定 candidate 是否显著劣化；
3. ``--apply`` 时把 Redis 实验 Hash 的 ``traffic`` 置 0 并写入审计记录。

``traffic=0`` 的语义与后端 ``assignVariant`` 完全对齐：``hash >= 0`` 恒成立，
所有用户返回 ``variants[0]``（对照组），因此回滚是即时且确定性的，不需要重启发。

安全边界（有意为之）：
- 样本不足一律 ``hold``，绝不因小样本波动回滚；
- 只回滚、不自动晋级：candidate 更好时输出 ``keep``，晋级仍走 ``promotion_gate`` 的人工审批；
- 默认 dry-run，``--apply`` 才写 Redis；重复执行幂等（已是 0 再写 0）。

运行示例：:

    python ml/scripts/canary_rollback.py --metrics canary.json
    python ml/scripts/canary_rollback.py --metrics canary.json \\
        --experiment exp_ab12cd34 --redis-url redis://localhost:6379/0 \\
        --apply --out rollback_evidence.json
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

SCHEMA_VERSION = "canary-rollback-v1"
# 实验配置的存储位置，与后端 AdminExperimentService.EXPERIMENT_PREFIX 保持一致。
EXPERIMENT_PREFIX = "rec:ab:experiment:"
# 回滚审计日志：保留最近 N 条，供管理端/排障查看「谁因为什么被收回流量」。
ROLLBACK_LOG_KEY = "rec:ab:rollback_log"
ROLLBACK_LOG_LIMIT = 199

# 默认阈值：CTR 相对下降 10% 且统计显著即回滚；停留与点赞率的容忍度更窄，
# 因为它们对「内容质量下降」比点击率更敏感（点击受标题影响，停留反映真实消费）。
DEFAULT_MIN_EXPOSURES = 1000
DEFAULT_MAX_CTR_DROP = 0.10
DEFAULT_MAX_DWELL_DROP = 0.05
DEFAULT_MAX_LIKE_DROP = 0.10
DEFAULT_ALPHA = 0.05


@dataclass(frozen=True)
class BucketMetrics:
    """单个实验桶的聚合指标；字段全部来自离线导出的行为/曝光事实。"""

    exposures: int
    clicks: int
    dwell_ms_avg: float
    like_rate: float

    @property
    def ctr(self) -> float:
        """点击率；曝光为 0 时返回 0，避免除零（调用方会先判样本量）。"""
        return self.clicks / self.exposures if self.exposures > 0 else 0.0


@dataclass
class Decision:
    """回滚决策：动作 + 原因 + 指标差值，全部可序列化归档。"""

    action: str
    reasons: list[str] = field(default_factory=list)
    deltas: dict[str, float] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """转成稳定顺序的 JSON 结构，便于逐字节比对与审计。"""
        return {
            "action": self.action,
            "reasons": list(self.reasons),
            "deltas": {key: round(value, 6) for key, value in sorted(self.deltas.items())},
        }


def _to_float(value: Any, name: str) -> float:
    """把 JSON 里的数值字段转成 float；缺失或非数字抛 ValueError。"""
    if isinstance(value, bool) or value is None:
        raise ValueError(f"{name} must be a number")
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be a number") from exc


def _to_int(value: Any, name: str) -> int:
    """把计数类字段转成非负整数；小数与负数一律拒绝（指标快照必须自洽）。"""
    number = _to_float(value, name)
    if number < 0 or number != int(number):
        raise ValueError(f"{name} must be a non-negative integer")
    return int(number)


def parse_metrics(payload: Mapping[str, Any]) -> dict[str, BucketMetrics]:
    """解析指标快照，返回 {桶名: BucketMetrics}。

    ``payload`` 形如 ``{"buckets": {"control": {...}, "candidate": {...}}}``。
    必填键缺失或类型非法都抛 ValueError——指标不可信时宁可报错也不猜。
    """
    buckets = payload.get("buckets")
    if not isinstance(buckets, Mapping) or not buckets:
        raise ValueError("metrics payload must contain a non-empty 'buckets' object")
    parsed: dict[str, BucketMetrics] = {}
    for name, raw in buckets.items():
        if not isinstance(raw, Mapping):
            raise ValueError(f"bucket {name} must be an object")
        parsed[str(name)] = BucketMetrics(
            exposures=_to_int(raw.get("exposures"), f"{name}.exposures"),
            clicks=_to_int(raw.get("clicks"), f"{name}.clicks"),
            dwell_ms_avg=_to_float(raw.get("dwellMsAvg", 0), f"{name}.dwellMsAvg"),
            like_rate=_to_float(raw.get("likeRate", 0), f"{name}.likeRate"),
        )
    return parsed


def two_proportion_z_test(
    successes_a: int, total_a: int, successes_b: int, total_b: int
) -> tuple[float, float]:
    """双比例 z 检验，返回 (z, 单侧 p 值)；p 越小说明 B 比 A 差得越显著。

    用合并比例估计标准误（pooled），这是比较两个独立比例的常规做法。
    任一样本为空或方差为 0 时返回 (0.0, 1.0)：无法判定即视为「不显著」，
    绝不会因为退化输入触发回滚。
    """
    if total_a <= 0 or total_b <= 0:
        return 0.0, 1.0
    pooled = (successes_a + successes_b) / (total_a + total_b)
    if pooled <= 0.0 or pooled >= 1.0:
        return 0.0, 1.0
    standard_error = math.sqrt(pooled * (1 - pooled) * (1 / total_a + 1 / total_b))
    if standard_error == 0.0:
        return 0.0, 1.0
    z = ((successes_a / total_a) - (successes_b / total_b)) / standard_error
    # 单侧：只关心 candidate 比 control 差，故取右尾概率。
    p_value = 0.5 * math.erfc(z / math.sqrt(2))
    return z, p_value


def _relative_drop(baseline: float, observed: float) -> float:
    """相对下降幅度（正数表示变差）；baseline 为 0 时无法比较，返回 0。"""
    if baseline <= 0:
        return 0.0
    return (baseline - observed) / baseline


def decide(
    control: BucketMetrics,
    candidate: BucketMetrics,
    *,
    min_exposures: int = DEFAULT_MIN_EXPOSURES,
    max_ctr_drop: float = DEFAULT_MAX_CTR_DROP,
    max_dwell_drop: float = DEFAULT_MAX_DWELL_DROP,
    max_like_drop: float = DEFAULT_MAX_LIKE_DROP,
    alpha: float = DEFAULT_ALPHA,
) -> Decision:
    """判定是否回滚。

    顺序即优先级：
    1. 任一侧曝光不足 → ``hold``（样本不足不做判断）；
    2. control 无点击 → ``hold``（基线为 0，任何比例都无意义）；
    3. CTR 相对下降超阈值且单侧 z 检验显著 → ``rollback``；
    4. 平均停留或点赞率相对下降超阈值 → ``rollback``；
    5. 其余（含 candidate 更好）→ ``keep``。

    纯函数：同一输入必得同一输出，不读时钟、不触网。
    """
    deltas = {
        "ctrRelativeDrop": round(_relative_drop(control.ctr, candidate.ctr), 6),
        "dwellRelativeDrop": round(
            _relative_drop(control.dwell_ms_avg, candidate.dwell_ms_avg), 6
        ),
        "likeRelativeDrop": round(
            _relative_drop(control.like_rate, candidate.like_rate), 6
        ),
    }

    if control.exposures < min_exposures or candidate.exposures < min_exposures:
        return Decision(
            action="hold",
            reasons=[
                f"insufficient_exposures: control={control.exposures} "
                f"candidate={candidate.exposures} < {min_exposures}"
            ],
            deltas=deltas,
        )
    if control.ctr <= 0.0:
        return Decision(
            action="hold",
            reasons=["control_ctr_zero: baseline has no clicks, ratio is meaningless"],
            deltas=deltas,
        )

    reasons: list[str] = []
    z, p_value = two_proportion_z_test(
        control.clicks, control.exposures, candidate.clicks, candidate.exposures
    )
    if deltas["ctrRelativeDrop"] >= max_ctr_drop and p_value < alpha:
        reasons.append(
            f"ctr_drop_significant: relative={deltas['ctrRelativeDrop']:.4f} "
            f"z={z:.4f} p={p_value:.6f} < {alpha}"
        )
    if deltas["dwellRelativeDrop"] >= max_dwell_drop:
        reasons.append(
            f"dwell_drop: relative={deltas['dwellRelativeDrop']:.4f} "
            f">= {max_dwell_drop}"
        )
    if deltas["likeRelativeDrop"] >= max_like_drop:
        reasons.append(
            f"like_drop: relative={deltas['likeRelativeDrop']:.4f} "
            f">= {max_like_drop}"
        )

    if reasons:
        return Decision(action="rollback", reasons=reasons, deltas=deltas)
    return Decision(action="keep", reasons=["no_significant_regression"], deltas=deltas)


def build_record(
    *,
    experiment: str,
    decision: Decision,
    control: BucketMetrics,
    candidate: BucketMetrics,
    thresholds: Mapping[str, Any],
    decided_at: str,
    applied: bool,
) -> dict[str, Any]:
    """组装归档记录：决策、指标快照、阈值与是否已执行，便于事后复算。"""
    return {
        "schema": SCHEMA_VERSION,
        "experiment": experiment,
        "decidedAt": decided_at,
        "decision": decision.to_dict(),
        "applied": applied,
        "thresholds": dict(thresholds),
        "buckets": {
            "control": {
                "exposures": control.exposures,
                "clicks": control.clicks,
                "ctr": round(control.ctr, 6),
                "dwellMsAvg": control.dwell_ms_avg,
                "likeRate": control.like_rate,
            },
            "candidate": {
                "exposures": candidate.exposures,
                "clicks": candidate.clicks,
                "ctr": round(candidate.ctr, 6),
                "dwellMsAvg": candidate.dwell_ms_avg,
                "likeRate": candidate.like_rate,
            },
        },
    }


def apply_rollback(
    client: Any,
    experiment: str,
    decision: Decision,
    record: Mapping[str, Any],
    decided_at: str,
) -> dict[str, Any]:
    """把实验流量收回对照组并写审计日志，返回执行结果。

    ``client`` 只需实现 ``hset``/``rpush``/``ltrim``（redis-py 与测试替身都满足）。
    traffic 置 0 而不是删除 Hash：删除会让管理端丢失实验配置，也失去「何时因何
    回滚」的痕迹；置 0 与后端 ``assignVariant`` 的语义完全等价，且可随时改回。
    """
    key = EXPERIMENT_PREFIX + experiment
    client.hset(key, "traffic", "0")
    client.hset(key, "rollback_at", decided_at)
    client.hset(key, "rollback_reason", "; ".join(decision.reasons))
    client.rpush(ROLLBACK_LOG_KEY, json.dumps(record, ensure_ascii=False))
    # 只保留最近 N 条：审计日志不应无限增长。
    client.ltrim(ROLLBACK_LOG_KEY, -ROLLBACK_LOG_LIMIT - 1, -1)
    return {
        "experimentKey": key,
        "traffic": "0",
        "rolledBackAt": decided_at,
        "logKey": ROLLBACK_LOG_KEY,
    }


def _read_metrics(path: str) -> dict[str, Any]:
    """读取指标快照 JSON；结构非法时抛 ValueError 并由 CLI 转成退出码 2。"""
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("metrics file must contain a JSON object")
    return payload


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：解析指标 → 决策 → 按 flag 执行 → 输出证据 JSON。

    退出码：0=keep（无需动作）；1=hold（样本不足，需继续观察）；
    3=rollback（dry-run 时仅建议，--apply 时已执行）；2=执行异常。
    """
    parser = argparse.ArgumentParser(description="canary 指标劣化自动回滚")
    parser.add_argument("--metrics", required=True, help="按桶聚合的指标快照 JSON")
    parser.add_argument("--experiment", default=None, help="实验 ID；--apply 时必填")
    parser.add_argument(
        "--redis-url", default="redis://localhost:6379/0", help="写入实验配置的 Redis"
    )
    parser.add_argument("--apply", action="store_true", help="真正写 Redis 收回流量")
    parser.add_argument("--min-exposures", type=int, default=DEFAULT_MIN_EXPOSURES)
    parser.add_argument("--max-ctr-drop", type=float, default=DEFAULT_MAX_CTR_DROP)
    parser.add_argument("--max-dwell-drop", type=float, default=DEFAULT_MAX_DWELL_DROP)
    parser.add_argument("--max-like-drop", type=float, default=DEFAULT_MAX_LIKE_DROP)
    parser.add_argument("--alpha", type=float, default=DEFAULT_ALPHA)
    parser.add_argument("--out", default=None, help="证据 JSON 输出路径")
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.apply and not args.experiment:
        print("--apply requires --experiment", file=sys.stderr)
        return 2

    try:
        buckets = parse_metrics(_read_metrics(args.metrics))
        control = buckets.get("control")
        candidate = buckets.get("candidate")
        if control is None or candidate is None:
            raise ValueError("metrics must contain 'control' and 'candidate' buckets")

        decision = decide(
            control,
            candidate,
            min_exposures=args.min_exposures,
            max_ctr_drop=args.max_ctr_drop,
            max_dwell_drop=args.max_dwell_drop,
            max_like_drop=args.max_like_drop,
            alpha=args.alpha,
        )
        decided_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        thresholds = {
            "minExposures": args.min_exposures,
            "maxCtrDrop": args.max_ctr_drop,
            "maxDwellDrop": args.max_dwell_drop,
            "maxLikeDrop": args.max_like_drop,
            "alpha": args.alpha,
        }
        record = build_record(
            experiment=args.experiment or "",
            decision=decision,
            control=control,
            candidate=candidate,
            thresholds=thresholds,
            decided_at=decided_at,
            applied=False,
        )

        applied_detail: dict[str, Any] | None = None
        if args.apply and decision.action == "rollback":
            import redis  # 延迟导入：决策与单测不需要 redis 客户端

            client = redis.Redis.from_url(args.redis_url, decode_responses=True)
            try:
                applied_detail = apply_rollback(
                    client, args.experiment or "", decision, record, decided_at
                )
            finally:
                client.close()
            record["applied"] = True
            record["appliedDetail"] = applied_detail
    except Exception as exc:  # noqa: BLE001 - CLI 边界统一转退出码 2
        print(f"canary rollback failed: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(record, ensure_ascii=False, indent=2))
    if args.out:
        Path(args.out).write_text(
            json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    if decision.action == "rollback":
        if not args.apply:
            print(
                "dry-run：判定需回滚，未写 Redis；加 --apply --experiment <id> 执行",
                file=sys.stderr,
            )
        return 3
    return 1 if decision.action == "hold" else 0


if __name__ == "__main__":
    raise SystemExit(main())
