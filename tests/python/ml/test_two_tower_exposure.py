"""双塔曝光负采样与 IPS 权重对齐的口径测试。

被测对象：``ml/scripts/train_two_tower.py``。这里锁定三件最容易出错的事：
负例只能来自「同用户、有曝光、无正反馈」的笔记；物品剪枝后正例与权重必须同步
筛选；带权重损失确实按权重改变贡献（权重复位时与等权交叉熵一致）。
"""

import numpy as np
import pandas as pd
import pytest

from scripts.train_two_tower import (
    build_exposure_negatives,
    encode_interactions,
)


def _frame(rows: list[dict]) -> pd.DataFrame:
    """补齐 canonical 必需列，构造曝光表（缺省事件类型为 view）。"""
    frame = pd.DataFrame(rows)
    defaults = {"event_type": "view", "timestamp": 1, "position": 1, "dwell_time": 0}
    for column, value in defaults.items():
        if column not in frame.columns:
            frame[column] = value
    frame["event_type"] = frame["event_type"].fillna("view")
    return frame


def test_negative_sampling_only_uses_same_user_non_positive_rows():
    """测试点：负例必须来自同用户的非正反馈曝光，正反馈笔记不能被采成负例。

    预置：用户 u1 有一条 like 与两条 view，用户 u2 有一条 view；步骤：编码训练段
    并采样 2 个负例；预期：u1 的两条正例负例都落在 {103,104}，u2 的正例负例是
    105，且不会出现 101（唯一正例）。防止把用户自己点赞过的笔记当负例。
    """
    frame = _frame(
        [
            {"user_id": "u1", "note_id": "101", "event_type": "like"},
            {"user_id": "u1", "note_id": "103"},
            {"user_id": "u1", "note_id": "104"},
            {"user_id": "u2", "note_id": "105"},
            {"user_id": "u2", "note_id": "102", "event_type": "like"},
        ]
    )
    encoded = encode_interactions(frame, item_vocab="all")
    negatives = build_exposure_negatives(
        frame, encoded, negatives_per_positive=2, seed=7
    )

    note_index = encoded["note_to_idx"]
    index_note = {value: key for key, value in note_index.items()}
    pairs = encoded["positive_pairs"]
    assert negatives.shape == (len(pairs), 2)
    for row, (_, pair) in zip(negatives, pairs.iterrows()):
        sampled = {index_note[value] for value in row if value >= 0}
        if pair["user_id"] == "u1":
            assert sampled <= {"103", "104"}
            assert "101" not in sampled
        else:
            assert sampled == {"105"}


def test_item_vocab_pruning_keeps_pairs_and_weights_aligned():
    """测试点：min_item_exposures 剪枝后，正例对与权重必须同步收缩。

    预置：105 只曝光一次（会被 min_item_exposures=2 剪掉），其余笔记各两次；
    步骤：带权编码；预期：正例不再包含 105，权重长度等于剪枝后的正例数，
    且权重值对得上原正例顺序。防止权重错位让 IPS 把权重加到错误的样本上。
    """
    frame = _frame(
        [
            {"user_id": "u1", "note_id": "101", "event_type": "like"},
            {"user_id": "u1", "note_id": "101"},
            {"user_id": "u2", "note_id": "102", "event_type": "like"},
            {"user_id": "u1", "note_id": "102"},
            {"user_id": "u2", "note_id": "105", "event_type": "like"},
        ]
    )
    weights = np.array([1.0, 5.0, 2.0], dtype=np.float64)
    encoded = encode_interactions(
        frame, item_vocab="all", pair_weights=weights, min_item_exposures=2
    )

    # 105 只曝光一次被剪掉，剩下 101/102 两条正例；权重必须仍按原顺序对齐。
    assert "105" not in encoded["note_to_idx"]
    assert set(encoded["positive_pairs"]["note_id"].astype(str)) == {"101", "102"}
    assert len(encoded["pair_weights"]) == 2
    assert encoded["pair_weights"].tolist() == pytest.approx([1.0, 5.0])


def test_weighted_loss_matches_unweighted_when_weights_are_uniform():
    """测试点：权重全为 1 时，加权 in-batch 损失必须与普通交叉熵完全一致。

    预置：随机单位向量；步骤：分别用 weights=None 与 weights=ones 计算；
    预期：数值相等（1e-6）。防止加权分支把 reduction 写错、或漏掉归一化。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import in_batch_softmax_loss

    torch.manual_seed(0)
    user = torch.nn.functional.normalize(torch.randn(8, 16), dim=1)
    note = torch.nn.functional.normalize(torch.randn(8, 16), dim=1)
    base = in_batch_softmax_loss(user, note)
    weighted = in_batch_softmax_loss(user, note, weights=torch.ones(8))
    assert float(abs(base - weighted)) < 1e-6


def test_zero_weight_rows_are_excluded_from_the_normalized_mean():
    """测试点：权重 0 的样本不进入加权平均，等价于只对剩余样本求均值。

    预置：随机单位向量与权重 [0,1,1,1,1,1]；步骤：计算加权损失，并手算同一批
    logits 上后 5 行的交叉熵均值；预期：两者相等（1e-6）。防止实现只做
    ``sum(bce*w)/batch`` 而没有按权重和归一，导致学习率随权重尺度漂移。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import (
        TEMPERATURE,
        in_batch_softmax_loss,
    )

    torch.manual_seed(3)
    user = torch.nn.functional.normalize(torch.randn(6, 16), dim=1)
    note = torch.nn.functional.normalize(torch.randn(6, 16), dim=1)
    weights = torch.tensor([0.0, 1, 1, 1, 1, 1])

    dropped = in_batch_softmax_loss(user, note, weights=weights)
    logits = torch.mm(user, note.T) / TEMPERATURE
    per_row = torch.nn.functional.cross_entropy(
        logits, torch.arange(6, dtype=torch.long), reduction="none"
    )
    assert float(abs(dropped - per_row[1:].mean())) < 1e-6
