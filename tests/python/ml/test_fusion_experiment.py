"""几何融合与 X 式线性融合的口径测试。

被测对象：``ml/scripts/fusion_experiment.py``。融合公式会直接决定在线排序，
因此用可手算的小例子锁定两件事：线性分等于 Σ(weight×P)，以及两种融合在同一
分数画像上确实会给出相反顺序（否则这个实验没有存在意义）。
"""

import numpy as np
import pandas as pd
import pytest

from scripts.fusion_experiment import (
    GEOMETRIC_WEIGHTS,
    build_graded_relevance,
    fuse,
    split_by_request,
)


def test_linear_fusion_matches_x_weighted_sum():
    """测试点：linear 必须精确等于 X 的 Σ(weight×P) 再除以正权重总和。

    预置：六个目标概率都是 0.2；步骤：调用 fuse("linear")；
    预期：0.2（分子 0.2×权重总和，分母权重总和）。归一化只缩量纲，不改变排序。
    """
    predictions = np.full((1, 6), 0.2)
    assert fuse("linear", predictions)[0] == pytest.approx(0.2)


def test_linear_and_geometric_disagree_on_high_value_action():
    """测试点：评论概率高但 CTR 极低的候选，线性融合排第一、几何融合排第二。

    预置：候选 A=[ctr .01, like .2, collect .2, dwell .2, comment .9, share .2]，
    候选 B 六目标全 .2；步骤：分别融合；预期：linear A>B，geometric B>A。
    这锁定两种公式不是同一种排序，切换模式必须靠离线证据而不是直觉。
    """
    predictions = np.array(
        [
            [0.01, 0.2, 0.2, 0.2, 0.9, 0.2],
            [0.2, 0.2, 0.2, 0.2, 0.2, 0.2],
        ]
    )
    linear = fuse("linear", predictions)
    geometric = fuse("geometric", predictions)
    assert linear[0] > linear[1]
    assert geometric[1] > geometric[0]
    # 几何权重归一化后总和为 1；线性分除以正权重总和后同样落在 0~1。
    assert geometric.max() <= 1.0
    assert linear.max() <= 1.0
    assert sum(GEOMETRIC_WEIGHTS.values()) == pytest.approx(1.0)


def test_ctr_only_mode_uses_first_head():
    """测试点：ctr_only 基线只读第一列，防止把融合分误当点击概率。"""
    predictions = np.array([[0.7, 0.1, 0.1, 0.1, 0.1, 0.1]])
    assert fuse("ctr_only", predictions)[0] == pytest.approx(0.7)


def test_unknown_fusion_mode_raises():
    """测试点：未知模式必须报错，不能静默回退成某个默认公式。"""
    with pytest.raises(ValueError):
        fuse("magic", np.zeros((1, 6)))


def test_split_by_request_keeps_requests_whole_and_disjoint():
    """测试点：按 request_id 切分时，同一请求的全部行只落在训练或验证一侧。

    预置：6 个请求各 3 行，时间戳在请求之间交错；步骤：val_ratio=1/3 切分；
    预期：两侧 request_id 集合互斥、按请求最大时间戳保留最后两个请求。
    """
    rows = []
    for request in range(6):
        for offset in range(3):
            rows.append(
                {
                    "request_id": f"req-{request}",
                    "timestamp": 1000 + offset * 10 + request,
                }
            )
    frame = pd.DataFrame(rows)

    train_idx, val_idx, train_requests, val_requests, stats = split_by_request(
        frame,
        val_ratio=1 / 3,
        max_train_rows=1000,
        max_val_rows=1000,
    )

    assert set(train_requests).isdisjoint(set(val_requests))
    request_ids = frame["request_id"].to_numpy()
    assert set(request_ids[train_idx]).isdisjoint(set(request_ids[val_idx]))
    # 每个请求的 3 行必须完整落在同一侧，不能只取其中一部分。
    for request in train_requests:
        assert (request_ids[train_idx] == request).sum() == 3
    for request in val_requests:
        assert (request_ids[val_idx] == request).sum() == 3
    # 按请求最大时间戳排序，验证集是最后两个请求。
    assert set(val_requests) == {"req-4", "req-5"}
    assert stats["train_requests"] == 4
    assert stats["validation_requests"] == 2


def test_split_by_request_requires_request_id():
    """测试点：缺 request_id 时必须显式失败，不能退化成按行切分泄漏同一请求。"""
    frame = pd.DataFrame({"timestamp": [1, 2, 3]})
    with pytest.raises(ValueError):
        split_by_request(
            frame, val_ratio=0.2, max_train_rows=100, max_val_rows=100
        )


def test_graded_relevance_requires_all_six_labels():
    """测试点：分级相关度需要六个 label 列齐全，缺列时报错而不是少算一个动作。"""
    frame = pd.DataFrame({"label_ctr": [1.0, 0.0]})
    with pytest.raises(ValueError):
        build_graded_relevance(frame)


def test_graded_relevance_weights_high_value_actions_above_clicks():
    """测试点：一次分享/点赞的相关度必须高于一次点击，符合 X 的价值模型直觉。"""
    frame = pd.DataFrame(
        {
            "label_ctr": [1.0, 0.0, 0.0],
            "label_like": [0.0, 1.0, 0.0],
            "label_collect": [0.0, 0.0, 0.0],
            "label_dwell": [0.0, 0.0, 0.0],
            "label_comment": [0.0, 0.0, 0.0],
            "label_share": [0.0, 0.0, 1.0],
        }
    )
    relevance = build_graded_relevance(frame).to_numpy()
    assert relevance[2] > relevance[1] > relevance[0]
