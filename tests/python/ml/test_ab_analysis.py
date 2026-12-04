"""A/B 曝光归因与显著性分析的统计口径、输入清洗与确定性测试。"""

from __future__ import annotations

import json

import pytest

from scripts.ab_analysis import (
    build_report,
    chi_square_survival,
    load_rows,
    normal_survival_two_sided,
    prepare_rows,
    srm_check,
    two_proportion_test,
    variant_stats,
    wilson_interval,
)


def _exposures(
    *,
    control: int,
    control_positive: int,
    treatment: int,
    treatment_positive: int,
    experiment: str = "feed-ranker-v2",
    metric: str = "label_ctr",
) -> list[dict]:
    """构造两变体曝光行：正例集中在各变体前若干条，便于精确控制转化率。"""
    rows: list[dict] = []
    for index in range(control):
        rows.append(
            {
                "experiment": experiment,
                "variant": "control",
                "user_id": str(index),
                "note_id": str(index % 5),
                "timestamp": str(1_000 + index),
                metric: 1 if index < control_positive else 0,
            }
        )
    for index in range(treatment):
        rows.append(
            {
                "experiment": experiment,
                "variant": "treatment",
                "user_id": str(100_000 + index),
                "note_id": str(index % 5),
                "timestamp": str(2_000 + index),
                metric: 1 if index < treatment_positive else 0,
            }
        )
    return rows


class TestStatisticalPrimitives:
    """卡方尾概率、正态尾概率与 Wilson 区间的数值正确性。"""

    def test_chi_square_survival_matches_reference_quantile(self):
        """df=1 的 0.95 分位 3.841 对应尾概率 0.05。"""
        assert chi_square_survival(3.841, 1) == pytest.approx(0.05, abs=5e-4)
        assert chi_square_survival(0.0, 1) == 1.0

    def test_chi_square_rejects_non_positive_df(self):
        """自由度非正直接拒绝，避免出现无意义的 p 值。"""
        with pytest.raises(ValueError):
            chi_square_survival(1.0, 0)

    def test_normal_two_sided_matches_reference(self):
        """1.959964 对应双侧 0.05。"""
        assert normal_survival_two_sided(1.959964) == pytest.approx(0.05, abs=1e-5)
        assert normal_survival_two_sided(0.0) == pytest.approx(1.0)

    def test_wilson_interval_brackets_rate_and_is_bounded(self):
        """区间必须包含点估计并落在 [0,1]，零样本退化为 (0,0)。"""
        low, high = wilson_interval(50, 100)
        assert low < 0.5 < high
        assert 0.0 <= low <= high <= 1.0
        assert wilson_interval(0, 0) == (0.0, 0.0)


class TestInputCleaning:
    """必需列校验、身份行过滤与重复曝光去重。"""

    def test_duplicate_export_rows_are_dropped(self):
        """同一曝光重复导出只计一次。"""
        rows = _exposures(control=10, control_positive=1, treatment=10, treatment_positive=1)
        prepared = prepare_rows(rows + rows, "label_ctr")
        assert len(prepared) == 20

    def test_missing_identity_column_is_rejected(self):
        """缺 user_id 无法归因，必须报错而不是静默跳过。"""
        with pytest.raises(ValueError, match="user_id"):
            prepare_rows([{"experiment": "x", "variant": "a"}], "label_ctr")

    def test_missing_metric_column_is_rejected(self):
        """指标列缺失时报错并提示可用指标。"""
        with pytest.raises(ValueError, match="指标列"):
            prepare_rows(
                [{"experiment": "x", "variant": "a", "user_id": "1"}], "label_ctr"
            )

    def test_empty_identity_rows_are_skipped(self):
        """identity 为空的脏行不计入统计。"""
        rows = _exposures(control=3, control_positive=1, treatment=3, treatment_positive=1)
        rows.append({"experiment": "", "variant": "control", "user_id": "9", "label_ctr": 1})
        assert len(prepare_rows(rows, "label_ctr")) == 6

    def test_csv_loader_parses_numeric_cells(self, tmp_path):
        """CSV 输入按字符串读入，指标值需在清洗阶段转成数值。"""
        path = tmp_path / "exposures.csv"
        path.write_text(
            "experiment,variant,user_id,note_id,timestamp,label_ctr\n"
            "exp,a,1,10,100,1\n"
            "exp,a,2,10,101,0\n",
            encoding="utf-8",
        )
        prepared = prepare_rows(load_rows(path), "label_ctr")
        assert [row["metric_value"] for row in prepared] == [1.0, 0.0]

    def test_jsonl_loader_ignores_blank_lines(self, tmp_path):
        """JSONL 空行被忽略，不会破坏行计数。"""
        path = tmp_path / "exposures.jsonl"
        path.write_text(
            json.dumps({"experiment": "exp", "variant": "a", "user_id": "1", "label_ctr": 1})
            + "\n\n",
            encoding="utf-8",
        )
        assert len(load_rows(path)) == 1


class TestSrmAndComparison:
    """SRM 判定与两比例检验的结论方向。"""

    def test_srm_passes_on_declared_split(self):
        """观测与 50/50 声明配比一致时 SRM 通过。"""
        stats = variant_stats(
            prepare_rows(
                _exposures(control=1000, control_positive=80, treatment=1000, treatment_positive=110),
                "label_ctr",
            )
        )
        result = srm_check(stats, {"control": 0.5, "treatment": 0.5})
        assert result.degrees_of_freedom == 1
        assert result.chi_square == pytest.approx(0.0)
        assert result.p_value == pytest.approx(1.0)

    def test_srm_detects_nine_to_one_imbalance(self):
        """9:1 的实际分流在 50/50 声明下必须被判定为异常。"""
        stats = variant_stats(
            prepare_rows(
                _exposures(control=900, control_positive=10, treatment=100, treatment_positive=50),
                "label_ctr",
            )
        )
        result = srm_check(stats, {"control": 0.5, "treatment": 0.5})
        assert result.chi_square > 100
        assert result.p_value < 1e-6

    def test_single_variant_is_not_srm_applicable(self):
        """只有一组时无法判定分流，自由度为 0。"""
        stats = variant_stats(
            prepare_rows(_exposures(control=10, control_positive=1, treatment=0, treatment_positive=0), "label_ctr")
        )
        result = srm_check(stats, None)
        assert result.degrees_of_freedom == 0
        assert result.p_value == 1.0

    def test_detects_significant_lift(self):
        """8% → 11% 且样本充足时检验应显著，区间不含 0。"""
        stats = variant_stats(
            prepare_rows(
                _exposures(control=1000, control_positive=80, treatment=1000, treatment_positive=110),
                "label_ctr",
            )
        )
        control = next(item for item in stats if item.variant == "control")
        treatment = next(item for item in stats if item.variant == "treatment")
        result = two_proportion_test(control, treatment, min_exposures=100)
        assert result.absolute_lift == pytest.approx(0.03, abs=1e-9)
        assert result.significant is True
        assert result.ci_low > 0.0
        assert result.p_value < 0.05

    def test_underpowered_groups_are_not_significant(self):
        """样本量低于门槛时不给显著结论。"""
        stats = variant_stats(
            prepare_rows(_exposures(control=10, control_positive=1, treatment=10, treatment_positive=5), "label_ctr")
        )
        control = next(item for item in stats if item.variant == "control")
        treatment = next(item for item in stats if item.variant == "treatment")
        assert two_proportion_test(control, treatment, min_exposures=1000).significant is False

    def test_zero_exposure_arm_returns_neutral(self):
        """某一组零曝光时统计量记 0、p 值记 1，不产生除零。"""
        rows = prepare_rows(_exposures(control=5, control_positive=1, treatment=0, treatment_positive=0), "label_ctr")
        stats = variant_stats(rows)
        zero_arm = type(stats[0])(
            variant="empty",
            exposures=0,
            users=0,
            conversions=0.0,
            rate=0.0,
            ci_low=0.0,
            ci_high=0.0,
        )
        result = two_proportion_test(stats[0], zero_arm)
        assert result.p_value == 1.0
        assert result.significant is False


class TestReport:
    """报告聚合、结论分级与确定性。"""

    def test_report_groups_experiments_and_flags_srm_failure(self):
        """SRM 违反时整体结论为 fail，并记录失败实验。"""
        rows = _exposures(control=900, control_positive=10, treatment=100, treatment_positive=50)
        report = build_report(
            rows, expected_shares={"feed-ranker-v2": {"control": 0.5, "treatment": 0.5}}
        )
        assert report["schema"] == "ab-analysis-v1"
        assert report["decision"] == "fail"
        assert report["summary"]["srm_failures"] == ["feed-ranker-v2"]
        assert report["experiments"][0]["srm"]["passed"] is False

    def test_underpowered_experiment_warns(self):
        """样本量不足时结论为 warn 并给出提示。"""
        report = build_report(_exposures(control=10, control_positive=1, treatment=10, treatment_positive=2))
        assert report["decision"] == "warn"
        assert report["summary"]["warnings"]

    def test_healthy_experiment_passes(self):
        """分流正常、样本充足时结论为 pass。"""
        report = build_report(
            _exposures(control=1000, control_positive=80, treatment=1000, treatment_positive=110),
            expected_shares={"feed-ranker-v2": {"control": 0.5, "treatment": 0.5}},
        )
        experiment = report["experiments"][0]
        assert report["decision"] == "pass"
        assert experiment["baseline"] == "control"
        assert experiment["significant_treatments"] == ["treatment"]
        assert experiment["comparisons"][0]["relative_lift"] == pytest.approx(0.375, abs=1e-6)

    def test_report_is_deterministic(self):
        """同输入两次生成的报告逐字节一致。"""
        rows = _exposures(control=500, control_positive=40, treatment=500, treatment_positive=60)
        first = build_report(rows)
        second = build_report(list(reversed(rows)))
        assert json.dumps(first, sort_keys=True) == json.dumps(second, sort_keys=True)
