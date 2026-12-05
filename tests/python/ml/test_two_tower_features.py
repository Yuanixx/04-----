"""双塔侧特征的契约测试：维度、量纲、平滑、位置纠偏与退化路径。

这些断言保护的是「特征口径」本身，而不是模型效果：任何改动让曝光计数退回线性
归一、让转化率不做平滑、或让缺列数据直接崩溃，都应该在这里被挡住。
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from scripts.two_tower_features import (
    NOTE_FEATURE_DIM,
    USER_FEATURE_DIM,
    build_note_features,
    build_user_features,
)


def _frame(
    rows: list[tuple],
    *,
    with_labels: bool = True,
    with_requests: bool = True,
) -> pd.DataFrame:
    """按 (user, note, event, position, dwell, ts, request) 构造规范交互表。"""
    columns = ["user_id", "note_id", "event_type", "position", "dwell_time", "timestamp"]
    frame = pd.DataFrame(
        [row[:6] for row in rows],
        columns=columns,
    )
    frame["request_id"] = [row[6] if with_requests else f"r{i}" for i, row in enumerate(rows)]
    frame["category_id"] = np.nan
    frame["author_id"] = np.nan
    frame["device_id"] = np.nan
    if with_labels:
        frame["label_ctr"] = (frame["event_type"] == "click").astype(float)
        frame["label_like"] = (frame["event_type"] == "like").astype(float)
        frame["label_collect"] = (frame["event_type"] == "collect").astype(float)
        frame["label_dwell"] = (frame["dwell_time"] >= 15).astype(float)
        frame["label_comment"] = (frame["event_type"] == "comment").astype(float)
        frame["label_share"] = (frame["event_type"] == "share").astype(float)
    return frame


def _rows(note: str, count: int, *, event: str = "view", position: int = 1,
          dwell: float = 0.0, start: int = 0) -> list[tuple]:
    """生成同一物品的连续曝光行，用户与时间戳随行号变化。"""
    return [
        (f"u{i % 7}", note, event, position, dwell, 1732110732 + start + i, "req")
        for i in range(count)
    ]


class TestNoteFeatures:
    """笔记侧特征：规模、平滑、位置纠偏与稀疏兜底。"""

    def test_shape_range_and_determinism(self):
        data = _frame(_rows("popular", 60))
        values = ["popular", "missing"]

        first = build_note_features(data, values)
        second = build_note_features(data, values)

        assert first.shape == (2, NOTE_FEATURE_DIM)
        assert first.dtype == np.float32
        assert np.isfinite(first).all()
        assert (first >= 0).all() and (first <= 1).all()
        np.testing.assert_array_equal(first, second)

    def test_popularity_uses_log_scale_not_linear(self):
        """中位曝光 8 次的物品，特征应约为 0.23 而不是 0.0008。"""
        data = _frame(_rows("rare", 8) + _rows("popular", 800, start=1000))

        features = build_note_features(data, ["rare", "popular"])

        assert features[0, 0] == pytest.approx(np.log1p(8) / np.log1p(10000), rel=1e-4)
        assert features[1, 0] == pytest.approx(np.log1p(800) / np.log1p(10000), rel=1e-4)
        assert features[1, 0] > features[0, 0]

    def test_click_rate_is_smoothed_toward_global_prior(self):
        """1 次曝光 1 次点击不能被当成 100% CTR。"""
        data = _frame(_rows("one", 1, event="click") + _rows("many", 200, start=100))

        features = build_note_features(data, ["one", "many"])

        assert features[0, 3] < 0.5
        assert features[0, 3] > 0.0

    def test_deep_position_clicks_get_higher_ips_rate(self):
        """同为 2 次点击：点击发生在深位的物品，纠偏 CTR 必须高于点击在首位的物品。"""
        rows = []
        # 两个物品各 60 条首位 + 60 条深位曝光，原始 CTR 完全相同。
        rows += _rows("deep", 60, event="view", position=10)
        rows += _rows("deep", 60, event="view", position=1, start=200)
        rows += _rows("deep", 2, event="click", position=10, start=400)
        rows += _rows("top", 60, event="view", position=10, start=600)
        rows += _rows("top", 60, event="view", position=1, start=800)
        rows += _rows("top", 2, event="click", position=1, start=1000)
        # 填充物品制造明确的位置效应：首位高点击、深位零点击。
        rows += _rows("filler", 300, event="click", position=1, start=1200)
        rows += _rows("filler", 300, event="view", position=10, start=1500)
        data = _frame(rows)

        features = build_note_features(data, ["deep", "top", "filler"])

        assert features[0, 3] == pytest.approx(features[1, 3], rel=1e-3)
        assert features[0, 4] > features[1, 4]

    def test_missing_label_columns_fall_back_to_event_type(self):
        data = _frame(_rows("clicked", 10, event="click") + _rows("viewed", 10), with_labels=False)

        features = build_note_features(data, ["clicked", "viewed"])

        assert features[0, 3] > features[1, 3]

    def test_does_not_mutate_input(self):
        data = _frame(_rows("popular", 20))
        before = data.copy(deep=True)

        build_note_features(data, ["popular"])

        pd.testing.assert_frame_equal(data, before)


class TestUserFeatures:
    """用户侧特征：活跃度单调、时间偏好归一与稀疏兜底。"""

    def test_shape_range_and_activity_ordering(self):
        rows = _rows("n1", 50) + [
            (f"heavy{i % 3}", "n1", "view", 1, 0.0, 1732110732 + 100 + i, "req")
            for i in range(300)
        ]
        data = _frame(rows)

        features = build_user_features(data, ["u0", "heavy0"])

        assert features.shape == (2, USER_FEATURE_DIM)
        assert np.isfinite(features).all()
        assert (features >= 0).all() and (features <= 1).all()
        assert features[1, 0] > features[0, 0]

    def test_hour_preference_is_a_normalized_share(self):
        rows = [
            ("u0", "n1", "view", 1, 0.0, 1732110732 + i, "req")
            for i in range(10)
        ]
        data = _frame(rows)

        features = build_user_features(data, ["u0"])
        hour_share = features[0, 17:23]

        assert hour_share.sum() == pytest.approx(1.0, rel=1e-5)
        assert (hour_share >= 0).all()

    def test_single_row_user_has_no_nan(self):
        data = _frame(_rows("n1", 1))

        features = build_user_features(data, ["u0"])

        assert np.isfinite(features).all()
        assert features[0, 0] > 0.0
