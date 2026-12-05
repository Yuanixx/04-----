"""bundle 对比脚本的取数与掩码口径测试。

被测对象：``ml/scripts/compare_slate_metrics.py`` 的 ``_load_bundle`` 与
``_score_rows``。对齐比较的前提是「不在词表里的行不能拿到 0 分冒充最不相关」，
这两个函数就是这条前提的实现，必须用最小 bundle 锁定。
"""

import json

import numpy as np
import pandas as pd
import pytest

from scripts.compare_slate_metrics import _load_bundle, _score_rows


def _write_bundle(tmp_path, name: str, users: dict, notes: dict) -> None:
    """写一个最小 bundle 目录（id_mapping + 双侧向量）。"""
    directory = tmp_path / name
    directory.mkdir()
    (directory / "id_mapping.json").write_text(
        json.dumps({"user_id_to_idx": users, "note_id_to_idx": notes}),
        encoding="utf-8",
    )
    np.save(directory / "user_embeddings.npy", np.eye(len(users), dtype=np.float32))
    # 笔记向量故意用不同尺度，确保点积与「行对齐」都能被断言出来。
    np.save(
        directory / "note_embeddings.npy",
        np.arange(1, len(notes) + 1, dtype=np.float32).reshape(len(notes), 1)
        @ np.ones((1, len(users)), dtype=np.float32)
        * 0.5,
    )


def test_load_bundle_and_score_rows_mask_unknown_ids(tmp_path):
    """测试点：只有用户与笔记都在词表里的行才可打分，未知行不得拿 0 分。

    预置：bundle 里只有 u1/u2 与 n1/n2；步骤：对三行曝光打分；预期：
    第 1 行 known=True 且分数等于点积，第 2 行用户未知、第 3 行笔记未知，
    两者 known=False 且分数为 0。防止把不可评估行当成「最不相关」。
    """
    _write_bundle(tmp_path, "bundle", {"u1": 0, "u2": 1}, {"n1": 0, "n2": 1})
    mapping, users, notes = _load_bundle(tmp_path / "bundle")
    frame = pd.DataFrame(
        {
            "user_id": ["u1", "u9", "u2"],
            "note_id": ["n2", "n1", "n9"],
        }
    )

    known, scores = _score_rows(mapping, users, notes, frame)

    assert known.tolist() == [True, False, False]
    # u1 = 单位向量第 0 维；n2 向量全维 2*0.5=1.0，点积为 1.0。
    assert scores[0] == pytest.approx(1.0)
    assert scores[1] == 0.0
    assert scores[2] == 0.0


def test_score_rows_keeps_row_alignment(tmp_path):
    """测试点：打分结果必须与输入行顺序严格对齐（不能按 groupby 顺序重排）。

    预置：两行相同的用户、不同笔记；步骤：打分；预期：第 0 行分数对应第 1 个
    笔记、第 1 行对应第 2 个笔记，且两者不同。防止向量下标错位让差值解释反。
    """
    _write_bundle(tmp_path, "bundle", {"u1": 0}, {"n1": 0, "n2": 1})
    mapping, users, notes = _load_bundle(tmp_path / "bundle")
    frame = pd.DataFrame({"user_id": ["u1", "u1"], "note_id": ["n1", "n2"]})

    known, scores = _score_rows(mapping, users, notes, frame)

    assert known.tolist() == [True, True]
    assert scores[0] == pytest.approx(0.5)
    assert scores[1] == pytest.approx(1.0)
