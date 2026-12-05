"""位置偏差估计与 IPS 加权的口径测试。

被测对象：``ml/scripts/exposure_bias.py`` 的纯函数。这里不训练模型，只锁定三件
容易悄悄变味的事：位置分桶边界、propensity 的单调性（越靠后越小）、IPS 权重的
归一化与截断。用合成曝光可以精确写出期望点击率，避免真实数据噪声让断言失效。
"""

import numpy as np
import pandas as pd
import pytest

from scripts.exposure_bias import (
    DEFAULT_MAX_POSITION,
    bucket_position,
    click_labels,
    estimate_propensity,
    ips_weights,
)


def _exposures(rows: list[dict]) -> pd.DataFrame:
    """把字典列表转成曝光表，补齐 estimate_propensity 需要的最小列。"""
    frame = pd.DataFrame(rows)
    if "label_ctr" not in frame.columns:
        frame["label_ctr"] = 0
    return frame


def _position_samples(position: int, impressions: int, clicks: int) -> list[dict]:
    """生成指定位置的曝光行：前 clicks 条点击、其余不点击。"""
    return [
        {"position": position, "label_ctr": 1 if index < clicks else 0}
        for index in range(impressions)
    ]


def test_bucket_position_clamps_invalid_and_deep_values():
    """测试点：脏位置归到第 1 位，深位截断到桶上限。

    预置：0、负数、NaN、1、3、99；步骤：逐个 bucket_position；预期：前三个都是 1，
    3 保持 3，99 截断为 DEFAULT_MAX_POSITION。防止低质量数据把权重放大到极端。
    """
    assert bucket_position(0) == 1
    assert bucket_position(-2) == 1
    assert bucket_position(float("nan")) == 1
    assert bucket_position(1) == 1
    assert bucket_position(3) == 3
    assert bucket_position(99) == DEFAULT_MAX_POSITION


def test_estimate_propensity_recovers_monotone_position_curve():
    """测试点：位置点击率越高，估计出的检视概率越大，首位恒为 1。

    预置：第 1 位 1000 次曝光 100 次点击，第 10 位 1000 次曝光 10 次点击；
    步骤：estimate_propensity；预期：propensity(1)=1.0、propensity(10)≈0.1
    （允许 Beta 平滑带来的偏差）。防止实现把位置顺序弄反或没有归一化。
    """
    frame = _exposures(_position_samples(1, 1000, 100) + _position_samples(10, 1000, 10))
    model = estimate_propensity(frame)

    assert model.propensity_for(1) == pytest.approx(1.0, abs=1e-6)
    assert model.propensity_for(10) == pytest.approx(0.1, abs=0.02)
    assert model.impressions[1] == 1000
    assert model.clicks[10] == 10
    assert model.warnings == []


def test_estimate_propensity_warns_and_borrows_for_thin_buckets():
    """测试点：曝光太少的位置桶不单独估计，沿用相邻可信桶并留下 warning。

    预置：位置 1/2 各 200 次曝光，位置 9 只有 3 次曝光；步骤：估计；预期：
    位置 9 的 propensity 等于位置 2（最近的可信桶），并产生一条 warning。
    防止长尾位置用 3 次曝光得出 0 或 100% 点击率。
    """
    frame = _exposures(
        _position_samples(1, 200, 80)
        + _position_samples(2, 200, 40)
        + _position_samples(9, 3, 3)
    )
    model = estimate_propensity(frame, min_impressions_per_bucket=30)

    assert model.propensity_for(9) == pytest.approx(model.propensity_for(2))
    assert any("位置 9" in warning for warning in model.warnings)


def test_ips_weights_are_normalized_and_reward_deep_positions():
    """测试点：IPS 权重均值归一到 1，深位权重大于首位，且不超过上限。

    预置：位置 1 与位置 10 各 100 次曝光；步骤：ips_weights；预期：均值≈1、
    位置 10 的权重 > 位置 1、单条最大权重 ≤ max_weight。防止权重整体缩放导致
    学习率语义改变，或深位权重无限放大。
    """
    frame = _exposures(_position_samples(1, 100, 50) + _position_samples(10, 100, 5))
    model = estimate_propensity(frame)
    weights = ips_weights(frame, model, max_weight=10.0)

    assert float(weights.mean()) == pytest.approx(1.0, abs=1e-6)
    assert weights[100:].mean() > weights[:100].mean()
    assert float(weights.max()) <= 10.0


def test_click_labels_falls_back_to_event_type():
    """测试点：没有 label_ctr 列时用 event_type 判点击。

    预置：click/view 两种事件且无 label 列；步骤：click_labels；预期：
    click 行是 True、view 行是 False。防止旧格式数据被当成全负样本。
    """
    frame = pd.DataFrame({"event_type": ["click", "view", "like"]})
    assert click_labels(frame).tolist() == [True, False, False]


def test_estimate_propensity_rejects_empty_or_clickless_input():
    """测试点：空表与零点击必须报错，而不是返回全 1 的假模型。

    预置：空表、全负曝光；步骤：estimate_propensity；预期：分别抛 ValueError。
    防止位置偏差在无信号时被静默当成「没有偏差」。
    """
    with pytest.raises(ValueError):
        estimate_propensity(pd.DataFrame(columns=["position", "label_ctr"]))
    with pytest.raises(ValueError):
        estimate_propensity(_exposures([{"position": 1, "label_ctr": 0}]))
