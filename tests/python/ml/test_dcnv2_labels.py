"""DCN-V2 六目标标签准备测试：验证 impression 多热标签完整保留及回退规则。"""

import pandas as pd
import pytest

pytest.importorskip("torch")

from scripts.baseline_data import EVENT_LABELS, OPTIONAL_INTERACTION_LABEL_COLUMNS
from scripts.train_dcnv2 import prepare_tensors


def _interaction(**overrides):
    """创建满足 canonical schema 的单行交互，并允许测试覆盖标签或事件类型。"""
    row = {
        "user_id": "7",
        "note_id": "42",
        "event_type": "click",
        "timestamp": 100,
        "position": 1,
        "dwell_time": 0,
        "category_id": "",
        "author_id": "",
        "device_id": "web",
    }
    row.update(overrides)
    return row


def test_prepare_tensors_preserves_complete_impression_multi_hot_labels():
    """测试点：完整六列 impression 标签应原样进入 [1,6] 训练张量。

    预置：单行 click 交互并显式给出全部六个 label_* 列（ctr/like/collect/
    comment 为 1）；步骤：prepare_tensors 后回读标签张量；预期：张量等于
    [[1,1,1,0,1,0]] 且可选标签列全部保留在数据列中。防止实现退化为单一
    event_type 标签丢失多热监督。
    """
    row = _interaction(
        label_ctr=1,
        label_like=1,
        label_collect=1,
        label_dwell=0,
        label_comment=1,
        label_share=0,
    )

    _, labels, _, data = prepare_tensors(pd.DataFrame([row]))

    assert set(OPTIONAL_INTERACTION_LABEL_COLUMNS) <= set(data.columns)
    assert labels.tolist() == [[1.0, 1.0, 1.0, 0.0, 1.0, 0.0]]


def test_prepare_tensors_falls_back_to_event_type_without_complete_label_contract():
    """测试点：label 列不完整时应整体回退 event_type 推导，禁止混用监督。

    预置：like 事件加孤立 label_ctr=0（契约不完整）；步骤：prepare_tensors 后
    按事件名回读六目标；预期：仅 like=1 其余全 0，孤立 label_ctr 被忽略。
    防止部分列存在时产生"半推导半显式"的不一致标签。
    """
    row = _interaction(event_type="like", label_ctr=0)

    _, labels, _, _ = prepare_tensors(pd.DataFrame([row]))

    actual = dict(zip(EVENT_LABELS, labels[0].tolist()))
    assert actual == {
        "ctr": 0.0,
        "like": 1.0,
        "collect": 0.0,
        "dwell": 0.0,
        "comment": 0.0,
        "share": 0.0,
    }
