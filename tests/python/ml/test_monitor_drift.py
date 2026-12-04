"""漂移监控的 PSI 计算、结论分级与确定性测试。"""

from __future__ import annotations

from scripts.monitor_drift import (
    build_report,
    population_stability_index,
)


def _matrix(rows: int, dim: int, value: float) -> list[list[float]]:
    """构造指定规模的常量特征矩阵，便于精确控制分布。"""
    return [[value] * dim for _ in range(rows)]


def _labels(rows: int, positive: int = 0) -> list[list[float]]:
    """构造六目标标签矩阵；前 ``positive`` 行的 ctr 置 1。"""
    out = []
    for index in range(rows):
        row = [0.0] * 6
        if index < positive:
            row[0] = 1.0
        out.append(row)
    return out


class TestPopulationStabilityIndex:
    """PSI 的基本性质与边界。"""

    def test_identical_distribution_is_zero(self):
        """同一分布 PSI 必须接近 0。"""
        values = [float(index) for index in range(100)]
        assert population_stability_index(values, values, bins=10) < 1e-9

    def test_shifted_distribution_is_positive(self):
        """整体平移后 PSI 显著为正。"""
        baseline = [float(index) for index in range(100)]
        current = [float(index) + 200.0 for index in range(100)]
        assert population_stability_index(baseline, current, bins=10) > 0.25

    def test_empty_side_returns_zero(self):
        """任一侧为空时返回 0，交由缺失率门禁处理。"""
        assert population_stability_index([], [1.0, 2.0]) == 0.0

    def test_invalid_bins_rejected(self):
        """分箱数小于 2 直接拒绝。"""
        try:
            population_stability_index([1.0], [1.0], bins=1)
        except ValueError:
            return
        raise AssertionError("bins=1 应当抛 ValueError")


class TestDriftReport:
    """报告结构、结论分级与确定性。"""

    def test_stable_inputs_pass(self):
        """同分布、同标签率时结论为 pass。"""
        features = _matrix(50, 3, 1.0)
        report = build_report(features, _labels(50, 5), features, _labels(50, 5))
        assert report["decision"] == "pass"
        assert report["schema"] == "drift-report-v1"
        assert len(report["labels"]) == 6

    def test_distribution_shift_fails(self):
        """特征整体漂移时结论为 fail，并列出漂移特征。"""
        baseline = _matrix(50, 3, 1.0)
        current = _matrix(50, 3, 9.0)
        report = build_report(baseline, _labels(50, 5), current, _labels(50, 5))
        assert report["decision"] == "fail"
        assert report["summary"]["drift_features"]

    def test_label_shift_warns(self):
        """只有标签正例率明显变化时结论为 warn。"""
        features = _matrix(50, 3, 1.0)
        report = build_report(
            features, _labels(50, 5), features, _labels(50, 45)
        )
        assert report["decision"] == "warn"
        assert "ctr" in report["summary"]["label_warnings"]

    def test_missing_rate_jump_fails(self):
        """缺失率（零值占比）明显上升时结论为 fail。"""
        baseline = [[1.0, 1.0] for _ in range(100)]
        current = [[0.0, 1.0] for _ in range(100)]
        report = build_report(
            baseline, _labels(100, 10), current, _labels(100, 10)
        )
        assert report["decision"] == "fail"
        assert report["summary"]["missing_rate_failures"]

    def test_deterministic(self):
        """同输入两次生成的报告完全一致。"""
        baseline = _matrix(30, 2, 1.0)
        current = _matrix(30, 2, 2.0)
        first = build_report(baseline, _labels(30, 3), current, _labels(30, 3))
        second = build_report(baseline, _labels(30, 3), current, _labels(30, 3))
        assert first == second
