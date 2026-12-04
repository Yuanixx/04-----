"""发布门禁的纯逻辑：评估 shadow/canary 证据、生成晋级记录、校验阶段前置条件。

设计约束（对应主任务第 6 步）：

1. **离线分群门禁**必须真的通过，不能只看一个自由文本的「已评估」标签；
2. **shadow → canary → champion** 必须逐级晋级，后一级要求前一级的记录通过且指向
   同一 bundle 指纹，避免「拿 shadow 的证据直接跳 champion」；
3. **人工审批**是显式输入（审批人 + 工单），缺一项就不能生成记录；
4. 记录本身可归档、可复算：同一证据 + 同一审批输入生成逐字节一致的 JSON。

本模块不做任何远端调用；真正的 alias 变更由 `promote_model.py --apply` 触发，
这样门禁逻辑可以在没有 MLflow 的环境中完整测试。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Mapping

# 晋级记录结构版本：字段语义变化必须递增。
PROMOTION_SCHEMA = "promotion-record-v1"

# 期望的证据结构版本（shadow_canary.py 的产物）。
EVIDENCE_SCHEMA = "shadow-canary-v1"

# 四道离线门禁 + 汇总门禁；缺一个都视为证据不完整。
GATE_KEYS = ("schema_match", "auc", "ndcg_significance", "worst_segment", "passed")

# 允许的晋级阶段。
STAGES = ("shadow", "canary", "champion")

# 每个阶段要求的前置记录阶段；shadow 是入口，没有前置。
STAGE_PREREQUISITE = {"shadow": None, "canary": "shadow", "champion": "canary"}

# 默认最小样本量：低于该值分群指标的置信区间没有意义。
DEFAULT_MIN_SAMPLES = 200


def sha256_file(path: Path | str) -> str:
    """计算证据文件的 SHA-256，用于把记录钉在具体一份证据上。"""
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def evaluate_evidence(
    evidence: Any, *, min_samples: int = DEFAULT_MIN_SAMPLES
) -> dict[str, Any]:
    """评估一份 shadow/canary 证据是否足以晋级。

    Args:
        evidence: ``shadow_canary.py`` 产出的 JSON 对象。
        min_samples: 样本量下限；低于该值直接判不可晋级。

    Returns:
        ``{promotable, decision, problems, samples, gates}``。
        ``problems`` 为空才表示可晋级；每条问题都是可读的中文原因，便于写进记录。

    安全性：``decision == "promote"`` 但门禁失败/样本不足时，额外标记为自相矛盾——
    这类证据必须比普通 hold 更严格地拒绝，因为它说明上游门禁代码被绕过或改坏。
    """
    problems: list[str] = []
    if not isinstance(evidence, Mapping):
        return {
            "promotable": False,
            "decision": "",
            "problems": ["证据不是 JSON object"],
            "samples": 0,
            "gates": {},
        }

    if evidence.get("schema") != EVIDENCE_SCHEMA:
        problems.append(
            f"证据 schema 为 {evidence.get('schema')!r}，期望 {EVIDENCE_SCHEMA}"
        )

    samples_block = evidence.get("samples")
    count = 0
    if isinstance(samples_block, Mapping):
        raw_count = samples_block.get("count", 0)
        try:
            count = int(raw_count)
        except (TypeError, ValueError):
            count = 0
    if count < min_samples:
        problems.append(f"样本量 {count} < 下限 {min_samples}")

    gates_block = evidence.get("gates")
    gates: dict[str, bool] = {}
    if isinstance(gates_block, Mapping):
        missing = [key for key in GATE_KEYS if key not in gates_block]
        if missing:
            problems.append(f"缺少门禁项: {missing}")
        for key in GATE_KEYS:
            gates[key] = bool(gates_block.get(key))
    else:
        problems.append("证据缺少 gates")

    failed = [key for key, value in gates.items() if not value]
    if failed:
        problems.append(f"门禁未通过: {failed}")

    decision = str(evidence.get("decision", "")).strip().lower()
    if decision not in {"promote", "hold"}:
        problems.append(f"decision 非法: {decision!r}")
    if decision == "promote" and problems:
        # 自相矛盾：上游声称可晋级，但构造这条断言的条件并不成立。
        problems.append("decision=promote 与门禁/样本量矛盾")
    if decision == "hold":
        problems.append("decision=hold：离线门禁未通过")

    return {
        "promotable": not problems,
        "decision": decision,
        "problems": problems,
        "samples": count,
        "gates": gates,
    }


def validate_prior_record(
    stage: str, prior_record: Mapping[str, Any] | None, *, bundle_sha256: str
) -> list[str]:
    """校验前置阶段记录，返回问题列表（空表示通过）。

    规则：非 shadow 阶段必须有前置记录、结果通过、阶段匹配、bundle 指纹一致。
    指纹一致是重点：否则可以拿 A 模型的 shadow 记录去晋级 B 模型。
    """
    required = STAGE_PREREQUISITE.get(stage)
    if required is None:
        return []
    if not isinstance(prior_record, Mapping):
        return [f"阶段 {stage} 需要 {required} 阶段的通过记录，但未提供"]
    problems: list[str] = []
    if prior_record.get("schema") != PROMOTION_SCHEMA:
        problems.append(f"前置记录 schema 非法: {prior_record.get('schema')!r}")
    if prior_record.get("stage") != required:
        problems.append(
            f"前置记录阶段为 {prior_record.get('stage')!r}，期望 {required!r}"
        )
    if prior_record.get("result") != "passed":
        problems.append("前置记录不是 passed")
    if str(prior_record.get("bundle_sha256", "")) != bundle_sha256:
        problems.append("前置记录的 bundle_sha256 与本次不一致")
    return problems


def build_promotion_record(
    *,
    stage: str,
    model_name: str,
    model_version: str,
    bundle_sha256: str,
    evidence_sha256: str,
    evaluation: Mapping[str, Any],
    approver: str,
    ticket: str,
    approved_at: str,
    prior_record: Mapping[str, Any] | None = None,
    prior_record_sha256: str | None = None,
) -> dict[str, Any]:
    """生成一份可归档的晋级记录。

    Raises:
        ValueError: 阶段非法、证据不可晋级、缺少审批人或工单、前置记录不合规。
    """
    if stage not in STAGES:
        raise ValueError(f"未知阶段: {stage}")
    if not evaluation.get("promotable"):
        raise ValueError(
            "证据不可晋级: " + "; ".join(evaluation.get("problems") or ["未给出原因"])
        )
    if not approver.strip():
        raise ValueError("缺少审批人")
    if not ticket.strip():
        raise ValueError("缺少审批工单")
    if not model_name.strip() or not model_version.strip():
        raise ValueError("缺少模型名或版本")
    if not bundle_sha256.strip():
        raise ValueError("缺少 bundle 指纹")
    prior_problems = validate_prior_record(
        stage, prior_record, bundle_sha256=bundle_sha256
    )
    if prior_problems:
        raise ValueError("; ".join(prior_problems))

    return {
        "schema": PROMOTION_SCHEMA,
        "stage": stage,
        "model": {"name": model_name.strip(), "version": model_version.strip()},
        "bundle_sha256": bundle_sha256.strip(),
        "evidence": {
            "sha256": evidence_sha256,
            "decision": evaluation.get("decision"),
            "samples": int(evaluation.get("samples", 0)),
            "gates": dict(evaluation.get("gates") or {}),
        },
        "prior_record_sha256": prior_record_sha256 if prior_record is not None else None,
        "approval": {
            "approver": approver.strip(),
            "ticket": ticket.strip(),
            "approved_at": approved_at,
        },
        "result": "passed",
        "alias_applied": False,
    }


def write_record(record: Mapping[str, Any], path: Path | str) -> str:
    """按固定键序写出记录（LF 换行）并返回文件 sha256，供下一阶段引用。"""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(record, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    with target.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def load_json_object(path: Path | str) -> dict[str, Any]:
    """读取 JSON object；缺失或格式错误抛 ValueError。"""
    file = Path(path)
    if not file.exists():
        raise ValueError(f"缺少文件: {file}")
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"{file.name} 不是合法 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{file.name} 顶层必须是 JSON object")
    return data
