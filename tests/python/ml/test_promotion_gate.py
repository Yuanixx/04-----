"""发布门禁契约测试：证据不足不得晋级，阶段不得跳级，记录必须可复算。

这组用例锁的是发布纪律，而不是 MLflow 行为：

1. `decision=promote` 但门禁失败是「自相矛盾证据」，必须比 hold 更严格地拒绝；
2. canary 必须引用 shadow、champion 必须引用 canary，且三者指向同一 bundle 指纹；
3. 缺审批人或工单不能生成记录；
4. 同一证据 + 同一审批输入写出的记录逐字节一致，便于归档核对。
"""

from __future__ import annotations

import json

import pytest

from scripts.promotion_gate import (
    build_promotion_record,
    evaluate_evidence,
    validate_prior_record,
    write_record,
)
from scripts.promote_model import main as promote_main

BUNDLE = "a" * 64
EVIDENCE_SHA = "b" * 64


def evidence(decision: str = "promote", count: int = 240, **gates):
    """构造一份 shadow-canary 证据，默认全门禁通过。"""
    base_gates = {
        "schema_match": True,
        "auc": True,
        "ndcg_significance": True,
        "worst_segment": True,
        "passed": True,
    }
    base_gates.update(gates)
    return {
        "schema": "shadow-canary-v1",
        "decision": decision,
        "samples": {"count": count},
        "gates": base_gates,
    }


def record(stage: str, eval_result, prior=None):
    """用固定审批输入构造记录，保证用例可复算。"""
    return build_promotion_record(
        stage=stage,
        model_name="recsys-dcnv2-fine",
        model_version="2",
        bundle_sha256=BUNDLE,
        evidence_sha256=EVIDENCE_SHA,
        evaluation=eval_result,
        approver="alice",
        ticket="OPS-123",
        approved_at="2026-12-05T00:00:00+00:00",
        prior_record=prior,
        prior_record_sha256="c" * 64 if prior is not None else None,
    )


def test_all_gates_promote_is_promotable():
    """测试点：五道门禁全过且样本充足时应可晋级。"""
    result = evaluate_evidence(evidence())

    assert result["promotable"] is True
    assert result["problems"] == []
    assert result["samples"] == 240


def test_hold_is_not_promotable():
    """测试点：decision=hold 必须拒绝，并给出可读原因。"""
    result = evaluate_evidence(evidence(decision="hold"))

    assert result["promotable"] is False
    assert any("hold" in problem for problem in result["problems"])


def test_failed_gate_blocks_promotion():
    """测试点：任一单门禁失败都不可晋级，且问题里点名该门禁。"""
    result = evaluate_evidence(evidence(auc=False))

    assert result["promotable"] is False
    assert any("auc" in problem for problem in result["problems"])


def test_promote_with_failed_gate_is_flagged_as_contradiction():
    """测试点：decision=promote 但门禁失败属于自相矛盾，必须额外标记。

    这种证据通常意味着上游「先写 decision 再算门禁」或门禁被绕过，
    只按普通 hold 处理会掩盖一个更严重的缺陷。
    """
    result = evaluate_evidence(evidence(worst_segment=False))

    assert result["promotable"] is False
    assert any("矛盾" in problem for problem in result["problems"])


def test_too_few_samples_blocks_promotion():
    """测试点：样本量低于下限时拒绝（分群指标没有统计意义）。"""
    result = evaluate_evidence(evidence(count=10), min_samples=200)

    assert result["promotable"] is False
    assert any("样本量" in problem for problem in result["problems"])


def test_missing_gate_key_blocks_promotion():
    """测试点：缺少门禁项视为证据不完整，不能默认通过。"""
    data = evidence()
    del data["gates"]["ndcg_significance"]

    result = evaluate_evidence(data)

    assert result["promotable"] is False
    assert any("ndcg_significance" in problem for problem in result["problems"])


def test_canary_requires_shadow_record():
    """测试点：canary 阶段缺少 shadow 记录时必须拒绝。"""
    result = evaluate_evidence(evidence())

    assert validate_prior_record("canary", None, bundle_sha256=BUNDLE)
    with pytest.raises(ValueError, match="shadow"):
        record("canary", result, prior=None)


def test_prior_record_bundle_mismatch_blocks_transition():
    """测试点：前置记录指向别的 bundle 指纹时必须拒绝（防跨模型借用记录）。"""
    shadow = record("shadow", evaluate_evidence(evidence()))

    problems = validate_prior_record(
        "canary", shadow, bundle_sha256="d" * 64
    )

    assert any("bundle_sha256" in problem for problem in problems)
    with pytest.raises(ValueError, match="bundle_sha256"):
        build_promotion_record(
            stage="canary",
            model_name="recsys-dcnv2-fine",
            model_version="2",
            bundle_sha256="d" * 64,
            evidence_sha256=EVIDENCE_SHA,
            evaluation=evaluate_evidence(evidence()),
            approver="alice",
            ticket="OPS-123",
            approved_at="2026-12-05T00:00:00+00:00",
            prior_record=shadow,
            prior_record_sha256="c" * 64,
        )


def test_champion_requires_canary_record():
    """测试点：champion 必须引用 canary 记录，不能用 shadow 直接跳级。"""
    shadow = record("shadow", evaluate_evidence(evidence()))

    with pytest.raises(ValueError, match="canary"):
        record("champion", evaluate_evidence(evidence()), prior=shadow)


def test_record_requires_approver_and_ticket():
    """测试点：审批人与工单都是必填，空串不能生成记录。"""
    result = evaluate_evidence(evidence())

    with pytest.raises(ValueError, match="审批人"):
        build_promotion_record(
            stage="shadow",
            model_name="m",
            model_version="1",
            bundle_sha256=BUNDLE,
            evidence_sha256=EVIDENCE_SHA,
            evaluation=result,
            approver="  ",
            ticket="OPS-1",
            approved_at="2026-12-05T00:00:00+00:00",
        )
    with pytest.raises(ValueError, match="工单"):
        build_promotion_record(
            stage="shadow",
            model_name="m",
            model_version="1",
            bundle_sha256=BUNDLE,
            evidence_sha256=EVIDENCE_SHA,
            evaluation=result,
            approver="alice",
            ticket="",
            approved_at="2026-12-05T00:00:00+00:00",
        )


def test_record_is_byte_deterministic(tmp_path):
    """测试点：同一证据与审批输入写出的记录逐字节一致。"""
    shadow = record("shadow", evaluate_evidence(evidence()))
    first = write_record(shadow, tmp_path / "a.json")
    second = write_record(shadow, tmp_path / "b.json")

    assert first == second
    assert (tmp_path / "a.json").read_bytes() == (tmp_path / "b.json").read_bytes()


def test_cli_check_exit_codes(tmp_path):
    """测试点：--check 对通过证据返回 0、对 hold 返回 1，且不写记录。"""
    passing = tmp_path / "pass.json"
    passing.write_text(json.dumps(evidence()), encoding="utf-8")
    holding = tmp_path / "hold.json"
    holding.write_text(json.dumps(evidence(decision="hold")), encoding="utf-8")

    assert promote_main(["--evidence", str(passing), "--stage", "shadow", "--check"]) == 0
    assert promote_main(["--evidence", str(holding), "--stage", "shadow", "--check"]) == 1


def test_cli_refuses_apply_outside_champion(tmp_path):
    """测试点：--apply 只能用于 champion，其它阶段直接用法错误退出。"""
    path = tmp_path / "pass.json"
    path.write_text(json.dumps(evidence()), encoding="utf-8")

    assert (
        promote_main(
            ["--evidence", str(path), "--stage", "shadow", "--apply",
             "--serving-evidence", "https://example.com/run/1"]
        )
        == 2
    )


def test_cli_writes_chained_records(tmp_path):
    """测试点：shadow → canary 记录能串起来，canary 记录引用 shadow 摘要。"""
    passing = tmp_path / "pass.json"
    passing.write_text(json.dumps(evidence()), encoding="utf-8")
    shadow_out = tmp_path / "shadow.json"
    canary_out = tmp_path / "canary.json"

    assert (
        promote_main(
            [
                "--evidence", str(passing), "--stage", "shadow",
                "--model-name", "recsys-dcnv2-fine", "--model-version", "2",
                "--bundle-sha256", BUNDLE,
                "--approver", "alice", "--ticket", "OPS-123",
                "--approved-at", "2026-12-05T00:00:00+00:00",
                "--out", str(shadow_out),
            ]
        )
        == 0
    )
    assert (
        promote_main(
            [
                "--evidence", str(passing), "--stage", "canary",
                "--model-name", "recsys-dcnv2-fine", "--model-version", "2",
                "--bundle-sha256", BUNDLE,
                "--approver", "bob", "--ticket", "OPS-124",
                "--approved-at", "2026-12-05T01:00:00+00:00",
                "--prior-record", str(shadow_out),
                "--out", str(canary_out),
            ]
        )
        == 0
    )

    canary = json.loads(canary_out.read_text(encoding="utf-8"))
    assert canary["stage"] == "canary"
    assert canary["prior_record_sha256"]
    assert canary["result"] == "passed"
    assert canary["alias_applied"] is False
