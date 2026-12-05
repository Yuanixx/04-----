"""canary 自动回滚的判定与执行契约测试。

回滚是线上唯一的自动破坏性动作，因此这里锁定三件事：小样本绝不触发、
显著劣化必须触发、执行只做「流量归零 + 审计留痕」。全部用例不连真实 Redis。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ML_ROOT = Path(__file__).resolve().parents[3] / "ml"
if str(ML_ROOT) not in sys.path:
    sys.path.insert(0, str(ML_ROOT))

from scripts import canary_rollback  # noqa: E402


class FakeRedis:
    """记录 hset/rpush/ltrim 调用的最小 Redis 替身。"""

    def __init__(self):
        self.hashes: dict[str, dict[str, str]] = {}
        self.lists: dict[str, list[str]] = {}
        self.trimmed: list[tuple[str, int, int]] = []
        self.closed = False

    def hset(self, key: str, field: str, value: str) -> int:
        self.hashes.setdefault(key, {})[field] = value
        return 1

    def rpush(self, key: str, value: str) -> int:
        self.lists.setdefault(key, []).append(value)
        return len(self.lists[key])

    def ltrim(self, key: str, start: int, end: int) -> bool:
        self.trimmed.append((key, start, end))
        items = self.lists.get(key, [])
        self.lists[key] = items[start:] if end == -1 else items[start : end + 1]
        return True

    def close(self) -> None:
        self.closed = True


def bucket(exposures: int, clicks: int, dwell: float = 3200.0, like: float = 0.03):
    """构造一个桶指标，默认值代表一份「健康」的基线。"""
    return canary_rollback.BucketMetrics(
        exposures=exposures, clicks=clicks, dwell_ms_avg=dwell, like_rate=like
    )


def test_insufficient_samples_hold_and_never_rollback():
    """测试点：任一侧曝光不足时必须 hold，绝不因小样本波动回滚。

    预置：candidate 曝光 50 < 1000，且 CTR 明显更差；步骤：decide；
    预期：action=hold，原因含 insufficient_exposures，deltas 仍被记录。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800),
        bucket(50, 1),
    )

    assert decision.action == "hold"
    assert any("insufficient_exposures" in reason for reason in decision.reasons)
    assert decision.deltas["ctrRelativeDrop"] > 0


def test_significant_ctr_drop_triggers_rollback():
    """测试点：CTR 相对下降超阈值且统计显著必须回滚。

    预置：control 4.0% vs candidate 3.2%（相对降 20%，大样本下显著）；
    预期：action=rollback，原因含 ctr_drop_significant 且带 z/p。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800),
        bucket(20_000, 640),
    )

    assert decision.action == "rollback"
    assert any("ctr_drop_significant" in reason for reason in decision.reasons)
    assert "z=" in " ".join(decision.reasons)


def test_small_nonsignificant_drop_keeps_traffic():
    """测试点：CTR 降幅在阈值内时不回滚（避免把噪声当劣化）。

    预置：control 4.0% vs candidate 3.9%；步骤：decide；预期：action=keep。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800),
        bucket(20_000, 780),
    )

    assert decision.action == "keep"
    assert decision.reasons == ["no_significant_regression"]


def test_dwell_regression_triggers_rollback_without_significance_test():
    """测试点：平均停留明显下降即回滚，不需要显著性检验。

    预置：CTR 持平、dwell 从 3200 掉到 2900（降 9.4% > 5%）；预期：rollback，
    原因含 dwell_drop——停留反映真实消费，比点击更难被标题噪声污染。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800, dwell=3200.0, like=0.03),
        bucket(20_000, 800, dwell=2900.0, like=0.03),
    )

    assert decision.action == "rollback"
    assert any("dwell_drop" in reason for reason in decision.reasons)


def test_like_rate_regression_triggers_rollback():
    """测试点：点赞率相对下降超阈值即回滚。

    预置：CTR 与停留持平、likeRate 0.030 → 0.024（降 20% > 10%）；预期：rollback。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800, dwell=3200.0, like=0.03),
        bucket(20_000, 800, dwell=3200.0, like=0.024),
    )

    assert decision.action == "rollback"
    assert any("like_drop" in reason for reason in decision.reasons)


def test_zero_control_ctr_holds_instead_of_dividing_by_zero():
    """测试点：基线无点击时不得给出回滚结论（比例无意义）。

    预置：control clicks=0；步骤：decide；预期：action=hold 且原因含 control_ctr_zero。
    """
    decision = canary_rollback.decide(bucket(20_000, 0), bucket(20_000, 0))

    assert decision.action == "hold"
    assert any("control_ctr_zero" in reason for reason in decision.reasons)


def test_candidate_better_never_auto_promotes():
    """测试点：candidate 更好时只能 keep，不能自动晋级。

    预置：candidate CTR 与停留全面优于 control；预期：action=keep——
    晋级仍须走 promotion_gate 的人工审批，自动回滚脚本没有晋级权限。
    """
    decision = canary_rollback.decide(
        bucket(20_000, 800, dwell=3000.0, like=0.025),
        bucket(20_000, 900, dwell=3400.0, like=0.032),
    )

    assert decision.action == "keep"
    assert all(value <= 0 for value in decision.deltas.values())


def test_apply_rollback_zeroes_traffic_and_writes_audit_log():
    """测试点：执行回滚只做「traffic=0 + 审计留痕」，且键名与后端前缀一致。

    预置：FakeRedis；步骤：apply_rollback；预期：实验 Hash 的 traffic="0"、
    写入 rollback_at/rollback_reason、审计列表追加一条 JSON 并做 ltrim。
    """
    client = FakeRedis()
    decision = canary_rollback.Decision(
        action="rollback", reasons=["ctr_drop_significant"], deltas={"ctrRelativeDrop": 0.2}
    )
    record = {"schema": canary_rollback.SCHEMA_VERSION, "experiment": "exp_x"}

    detail = canary_rollback.apply_rollback(
        client, "exp_x", decision, record, "2026-12-05T00:00:00+00:00"
    )

    key = "rec:ab:experiment:exp_x"
    assert key == detail["experimentKey"]
    assert client.hashes[key]["traffic"] == "0"
    assert client.hashes[key]["rollback_at"] == "2026-12-05T00:00:00+00:00"
    assert "ctr_drop_significant" in client.hashes[key]["rollback_reason"]
    logged = json.loads(client.lists[canary_rollback.ROLLBACK_LOG_KEY][0])
    assert logged["experiment"] == "exp_x"
    assert client.trimmed and client.trimmed[0][0] == canary_rollback.ROLLBACK_LOG_KEY


def test_parse_metrics_rejects_malformed_snapshot():
    """测试点：指标快照非法时必须报错，而不是用默认值静默继续。

    预置：clicks 为负数、缺 buckets；步骤：parse_metrics；预期：ValueError，
    因为错误的指标会导致错误的回滚决策。
    """
    with pytest.raises(ValueError):
        canary_rollback.parse_metrics({"buckets": {}})
    with pytest.raises(ValueError):
        canary_rollback.parse_metrics(
            {"buckets": {"control": {"exposures": 10, "clicks": -1}}}
        )


def test_two_proportion_test_is_deterministic_and_bounded():
    """测试点：z 检验必须确定性且 p 值在 [0,1] 内，退化输入返回不显著。

    预置：相同比例、空样本；步骤：two_proportion_z_test；
    预期：同比例 p≈0.5、空样本 p=1.0（无法判定即不显著）。
    """
    z, p = canary_rollback.two_proportion_z_test(400, 10_000, 400, 10_000)
    assert z == pytest.approx(0.0)
    assert p == pytest.approx(0.5)

    z2, p2 = canary_rollback.two_proportion_z_test(0, 0, 5, 100)
    assert (z2, p2) == (0.0, 1.0)


def test_cli_dry_run_reports_rollback_without_touching_redis(tmp_path, capsys):
    """测试点：默认 dry-run 只给建议，退出码 3，不写任何 Redis。

    预置：显著劣化的指标文件；步骤：main([...])；预期：返回 3、stdout 含
    rollback 决策、stderr 提示加 --apply。
    """
    metrics = {
        "buckets": {
            "control": {"exposures": 20000, "clicks": 800, "dwellMsAvg": 3200, "likeRate": 0.03},
            "candidate": {"exposures": 20000, "clicks": 640, "dwellMsAvg": 3200, "likeRate": 0.03},
        }
    }
    path = tmp_path / "metrics.json"
    path.write_text(json.dumps(metrics), encoding="utf-8")

    code = canary_rollback.main(["--metrics", str(path)])

    captured = capsys.readouterr()
    assert code == 3
    assert '"action": "rollback"' in captured.out
    assert "--apply" in captured.err


def test_cli_requires_experiment_when_applying(tmp_path):
    """测试点：--apply 缺 --experiment 必须直接失败（避免写错实验）。

    预置：合法指标文件但无 --experiment；步骤：main([--apply])；预期：返回 2。
    """
    path = tmp_path / "metrics.json"
    path.write_text(
        json.dumps(
            {"buckets": {"control": {"exposures": 2000, "clicks": 80},
                         "candidate": {"exposures": 2000, "clicks": 60}}}
        ),
        encoding="utf-8",
    )

    assert canary_rollback.main(["--metrics", str(path), "--apply"]) == 2
