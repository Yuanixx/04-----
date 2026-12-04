"""按 shadow → canary → champion 逐级晋级模型，并留下可归档的审批记录。

默认 dry-run：只评估证据、打印结论；写出记录需要 ``--out``，真正改 champion alias
需要 ``--stage champion --apply``（还要求 ``--serving-evidence``，把 serving 契约证据
一并写进 MLflow 标签，避免「离线过了但没跑过 serving」的模型拿到线上别名）。

用法::

    # 1) shadow：离线门禁通过后写第一份记录
    python ml/scripts/promote_model.py --stage shadow \
        --evidence .ci/evidence/shadow_canary.json \
        --model-name recsys-dcnv2-fine --model-version 2 \
        --bundle-sha256 "$BUNDLE_SHA" \
        --approver alice --ticket OPS-123 \
        --out .ci/evidence/promotion-shadow.json

    # 2) canary：必须引用 shadow 记录，且 bundle 指纹一致
    python ml/scripts/promote_model.py --stage canary \
        --evidence .ci/evidence/canary_metrics.json \
        --prior-record .ci/evidence/promotion-shadow.json ...

    # 3) champion：再加一次人工审批，才真正移动 alias
    python ml/scripts/promote_model.py --stage champion --apply \
        --evidence .ci/evidence/canary_metrics.json \
        --prior-record .ci/evidence/promotion-canary.json \
        --serving-evidence https://github.com/.../runs/123 \
        --model-name recsys-dcnv2-fine --model-version 2 ...

退出码：0 通过、1 门禁/参数拒绝、2 用法错误。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.promotion_gate import (  # noqa: E402
    DEFAULT_MIN_SAMPLES,
    STAGES,
    build_promotion_record,
    evaluate_evidence,
    load_json_object,
    sha256_file,
    write_record,
)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数；语义见模块文档。"""
    parser = argparse.ArgumentParser(description="按阶段晋级模型并记录审批")
    parser.add_argument("--evidence", type=Path, required=True, help="门禁证据 JSON")
    parser.add_argument("--stage", choices=STAGES, required=True, help="晋级阶段")
    parser.add_argument("--model-name", default="", help="MLflow 注册模型名")
    parser.add_argument("--model-version", default="", help="目标模型版本")
    parser.add_argument("--bundle-sha256", default="", help="候选 bundle 指纹")
    parser.add_argument("--approver", default="", help="审批人")
    parser.add_argument("--ticket", default="", help="审批工单/链接")
    parser.add_argument(
        "--approved-at", default=None, help="审批时间（ISO8601），默认当前 UTC"
    )
    parser.add_argument("--prior-record", type=Path, default=None, help="前置阶段记录")
    parser.add_argument("--out", type=Path, default=None, help="记录输出路径")
    parser.add_argument(
        "--serving-evidence", default="", help="serving 契约证据（--apply 时必需）"
    )
    parser.add_argument(
        "--min-samples", type=int, default=DEFAULT_MIN_SAMPLES, help="样本量下限"
    )
    parser.add_argument(
        "--check", action="store_true", help="只评估证据，不写记录、不动 alias"
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="真正修改 champion alias（仅 champion 阶段，需要 MLflow 凭据）",
    )
    return parser.parse_args(argv)


def _approved_at(value: str | None) -> str:
    """规范化审批时间：缺省取当前 UTC（秒级），显式输入原样保留。"""
    if value and value.strip():
        return value.strip()
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：评估 → 校验前置 → 写记录 →（可选）改 champion alias。"""
    args = parse_args(argv)
    if args.apply and args.stage != "champion":
        print("--apply 只允许用于 champion 阶段", file=sys.stderr)
        return 2
    if args.apply and not args.serving_evidence.strip():
        print("--apply 需要 --serving-evidence（serving 契约证据）", file=sys.stderr)
        return 2
    if not args.check and args.out is None:
        print("写记录需要 --out（或改用 --check 只评估）", file=sys.stderr)
        return 2

    try:
        evidence = load_json_object(args.evidence)
    except ValueError as exc:
        print(f"证据读取失败: {exc}", file=sys.stderr)
        return 1
    evidence_sha = sha256_file(args.evidence)
    evaluation = evaluate_evidence(evidence, min_samples=args.min_samples)

    if args.check:
        print(
            "门禁评估: "
            + json.dumps(
                {
                    "evidence": str(args.evidence),
                    "evidence_sha256": evidence_sha,
                    "promotable": evaluation["promotable"],
                    "decision": evaluation["decision"],
                    "samples": evaluation["samples"],
                    "gates": evaluation["gates"],
                    "problems": evaluation["problems"],
                },
                ensure_ascii=False,
            )
        )
        return 0 if evaluation["promotable"] else 1

    prior_record = None
    prior_sha = None
    if args.prior_record is not None:
        try:
            prior_record = load_json_object(args.prior_record)
        except ValueError as exc:
            print(f"前置记录读取失败: {exc}", file=sys.stderr)
            return 1
        prior_sha = sha256_file(args.prior_record)

    try:
        record = build_promotion_record(
            stage=args.stage,
            model_name=args.model_name,
            model_version=args.model_version,
            bundle_sha256=args.bundle_sha256,
            evidence_sha256=evidence_sha,
            evaluation=evaluation,
            approver=args.approver,
            ticket=args.ticket,
            approved_at=_approved_at(args.approved_at),
            prior_record=prior_record,
            prior_record_sha256=prior_sha,
        )
    except ValueError as exc:
        print(f"晋级被拒绝: {exc}", file=sys.stderr)
        if evaluation["problems"]:
            print("门禁问题: " + "; ".join(evaluation["problems"]), file=sys.stderr)
        return 1

    if args.apply:
        # 延迟导入：没有 MLflow 环境时，前面的门禁逻辑仍可完整工作与测试。
        try:
            from scripts.mlflow_tracker import (
                mark_model_promotion_eligible,
                set_model_alias,
            )

            mark_model_promotion_eligible(
                record["model"]["name"],
                record["model"]["version"],
                offline_metrics_evidence=str(args.evidence),
                serving_contract_evidence=args.serving_evidence.strip(),
                approved_by=f"{record['approval']['approver']} ({record['approval']['ticket']})",
            )
            set_model_alias(record["model"]["name"], record["model"]["version"], "champion")
        except Exception as exc:  # noqa: BLE001 - 记录必须如实反映失败原因
            print(f"champion alias 变更失败: {exc}", file=sys.stderr)
            return 1
        record["alias_applied"] = True

    record_sha = write_record(record, args.out)
    print(
        "晋级记录已写入: "
        + json.dumps(
            {
                "stage": record["stage"],
                "record": str(args.out),
                "record_sha256": record_sha,
                "bundle_sha256": record["bundle_sha256"],
                "alias_applied": record["alias_applied"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
