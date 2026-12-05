"""双塔冷物品导出的口径测试。

被测对象：``ml/scripts/train_two_tower.py`` 的 ``--export-include-cold-items``。
这里锁定「覆盖率补丁」的边界，而不是模型效果：

1. 开关默认关闭时导出内容与旧实现逐位一致（只有训练词表物品、行数等于映射键数）；
2. 打开后，输入数据里出现但训练词表没有的笔记必须真的进 ``note_embeddings.npy``
   与 ``id_mapping.json``，且行号与 npy 行严格对应；
3. 训练词表物品仍排在前面、顺序不变，已有 bundle 的映射可以复现；
4. 冷物品向量形状/有限值/单位范数正确，且只提供一个「未训练的随机 ID embedding」；
5. ``min_positives > 0`` 时冷物品不导出，``cold_items_exported`` 记为 0；
6. 同一 seed 下重复导出结果确定。
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd
import pytest

from scripts.train_two_tower import (
    NOTE_FEAT_DIM,
    encode_interactions,
    export_cold_note_selection,
    export_note_selection,
    parse_args,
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


def _train_frame() -> pd.DataFrame:
    """训练段：101/102 有正反馈，103 只曝光无正反馈。"""
    return _frame(
        [
            {"user_id": "u1", "note_id": "101", "event_type": "like"},
            {"user_id": "u1", "note_id": "102"},
            {"user_id": "u2", "note_id": "102", "event_type": "like"},
            {"user_id": "u3", "note_id": "103"},
            {"user_id": "u2", "note_id": "101"},
        ]
    )


def _full_frame() -> pd.DataFrame:
    """全量输入：训练段 + 两条只出现在验证段的笔记（900/901 是冷物品）。"""
    validation = [
        {"user_id": "u1", "note_id": "900", "event_type": "like", "timestamp": 90},
        {"user_id": "u2", "note_id": "901", "timestamp": 91},
    ]
    return pd.concat(
        [_train_frame(), _frame(validation)], ignore_index=True
    )


def _encoded_and_cold():
    """编码训练段并挑出冷物品，返回 (encoded, cold_values, cold_features)。"""
    encoded = encode_interactions(_train_frame(), item_vocab="all")
    cold_values, cold_features = export_cold_note_selection(encoded, _full_frame())
    return encoded, cold_values, cold_features


def _build_model(encoded, seed: int = 19):
    """按词表规模建一个（未训练的）双塔模型，只用于导出路径。"""
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TwoTower

    torch.manual_seed(seed)
    return TwoTower(
        num_users=len(encoded["user_to_idx"]),
        num_notes=len(encoded["note_to_idx"]),
    )


def test_default_export_contains_only_vocab_items(tmp_path):
    """测试点：默认关闭时导出只含训练词表物品，行数等于映射键数。

    预置：训练词表 {101,102,103}，全量输入还有 900/901；步骤：用默认参数（不追加
    冷物品特征）走一遍导出选择与 npy 落盘；预期：映射键就是词表、行号连续、
    npy 行数等于映射键数、冷物品一个都不在。防止开关默认值写成 True 悄悄改变
    已有 bundle 的行序。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import _export_embeddings

    assert parse_args(["--smoke-test"]).export_include_cold_items is False
    assert (
        parse_args(["--smoke-test", "--export-include-cold-items"])
        .export_include_cold_items
        is True
    )

    encoded = encode_interactions(_train_frame(), item_vocab="all")
    indices, mapping, filtered = export_note_selection(encoded, 0)
    assert filtered == 0
    assert list(mapping) == list(encoded["note_to_idx"])

    model = _build_model(encoded)
    _, note_path = _export_embeddings(
        model, encoded, tmp_path, torch.device("cpu"), note_indices=indices
    )
    note_emb = np.load(note_path)

    assert note_emb.shape[0] == len(mapping)
    assert sorted(mapping.values()) == list(range(len(mapping)))
    assert "900" not in mapping and "901" not in mapping


def test_cold_items_are_appended_with_matching_row_numbers(tmp_path):
    """测试点：打开后冷物品进映射与 npy，且行号与 npy 行严格对应。

    预置：500 条只出现在验证段；步骤：用 ``export_cold_note_selection`` 取冷物品，
    按主流程的规则（词表行数之后顺延）拼映射，再导出 npy；预期：900/901 按 id
    升序落在映射尾部，行号连续，且 npy 对应行等于「同 seed 单独前向该冷物品」的
    向量。防止映射与实际行错位——那会让 pgvector 里所有冷向量挂错 id。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import _export_embeddings, _untrained_note_vectors

    encoded, cold_values, cold_features = _encoded_and_cold()
    assert cold_values == ["900", "901"]
    assert cold_features.shape == (2, NOTE_FEAT_DIM)

    indices, vocab_mapping, _ = export_note_selection(encoded, 0)
    base_rows = len(indices)
    mapping = {
        **vocab_mapping,
        **{value: base_rows + offset for offset, value in enumerate(cold_values)},
    }

    model = _build_model(encoded)
    _, note_path = _export_embeddings(
        model,
        encoded,
        tmp_path,
        torch.device("cpu"),
        note_indices=indices,
        extra_note_features=cold_features,
        extra_seed=7,
    )
    note_emb = np.load(note_path)

    assert note_emb.shape[0] == len(mapping) == base_rows + 2
    assert mapping["900"] == base_rows and mapping["901"] == base_rows + 1
    expected = _untrained_note_vectors(
        model, cold_features, torch.device("cpu"), 7
    )
    np.testing.assert_allclose(
        note_emb[base_rows:], expected, rtol=0, atol=1e-6
    )


def test_vocab_items_keep_their_original_order_before_cold_items():
    """测试点：打开后训练词表物品仍排在前面，且顺序与不追加时完全一致。

    预置：同前；步骤：分别取「只词表」与「词表 + 冷物品」的映射；预期：词表部分
    的 id→行号完全相等，冷物品行号都大于词表物品的最大行号。防止把冷物品插在
    中间，让旧 bundle 的行号漂移。
    """
    encoded, cold_values, cold_features = _encoded_and_cold()
    indices, vocab_mapping, _ = export_note_selection(encoded, 0)
    assert cold_features.shape[0] == len(cold_values)

    base_rows = len(indices)
    mapping = {
        **vocab_mapping,
        **{value: base_rows + offset for offset, value in enumerate(cold_values)},
    }

    for note_id, row in vocab_mapping.items():
        assert mapping[note_id] == row
    vocab_max_row = max(vocab_mapping.values())
    assert min(mapping[value] for value in cold_values) > vocab_max_row
    assert list(mapping)[:base_rows] == list(vocab_mapping)


def test_cold_vectors_have_contract_shape_and_finite_values(tmp_path):
    """测试点：冷物品向量形状 128 维、全有限值、单位 L2 范数。

    预置：同前；步骤：导出后取冷物品行；预期：形状 (2, 128)、dtype float32、
    ``np.isfinite`` 全真、每行范数为 1（1e-5）。防止 BatchNorm 在 eval 下把
    零特征冷物品算成 NaN，或忘了归一化让内积检索与余弦不等价。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import _export_embeddings

    encoded, cold_values, cold_features = _encoded_and_cold()
    indices, _, _ = export_note_selection(encoded, 0)
    model = _build_model(encoded)
    _, note_path = _export_embeddings(
        model,
        encoded,
        tmp_path,
        torch.device("cpu"),
        note_indices=indices,
        extra_note_features=cold_features,
    )
    note_emb = np.load(note_path)
    cold_rows = note_emb[len(indices) :]

    assert cold_rows.shape == (len(cold_values), 128)
    assert cold_rows.dtype == np.float32
    assert np.isfinite(cold_rows).all()
    np.testing.assert_allclose(
        np.linalg.norm(cold_rows, axis=1), np.ones(len(cold_values)), rtol=1e-5
    )


def test_min_positives_suppresses_cold_items_and_metadata_reports_zero(tmp_path):
    """测试点：``min_positives > 0`` 时冷物品不导出，metadata 记 0。

    预置：同一份数据；步骤：用 ``export_min_positives=1`` 调冷物品选择，再以同一
    组参数跑一次 smoke 训练主流程；预期：选择结果为 (空, 0×32)，metadata 的
    ``stats["cold_items_exported"]`` 为 0、``num_exported_items`` 等于映射键数
    也等于 npy 行数。防止「过滤零反馈物品」与「补零反馈冷物品」两个开关互相抵消。
    """
    torch = pytest.importorskip("torch")  # noqa: F841 - 训练依赖必须可用

    encoded = encode_interactions(_train_frame(), item_vocab="all")
    cold_values, cold_features = export_cold_note_selection(
        encoded, _full_frame(), min_positives=1
    )
    assert cold_values == []
    assert cold_features.shape == (0, NOTE_FEAT_DIM)

    from scripts.train_two_tower import main

    output_dir = tmp_path / "bundle"
    main(
        [
            "--smoke-test",
            "--epochs",
            "1",
            "--batch-size",
            "16",
            "--item-vocab",
            "all",
            "--export-min-positives",
            "1",
            "--export-include-cold-items",
            "--skip-baseline-tables",
            "--output-dir",
            str(output_dir),
        ]
    )

    metadata = json.loads(
        (output_dir / "artifact_metadata.json").read_text(encoding="utf-8")
    )
    mapping = json.loads((output_dir / "id_mapping.json").read_text(encoding="utf-8"))
    note_emb = np.load(output_dir / "note_embeddings.npy")

    assert metadata["stats"]["cold_items_exported"] == 0
    assert metadata["stats"]["export_filtered_items"] > 0
    assert metadata["stats"]["num_exported_items"] == len(mapping["note_id_to_idx"])
    assert note_emb.shape[0] == len(mapping["note_id_to_idx"])
    assert metadata["config"]["export_include_cold_items"] is True


def test_repeated_export_is_deterministic_for_the_same_seed(tmp_path):
    """测试点：同一 seed 下重复导出结果确定，换 seed 只换冷物品行。

    预置：同一模型；步骤：同 seed 导出两次（不同目录）、seed+1 再导出一次；
    预期：同 seed 两份 npy 完全相等；换 seed 后词表行不变、冷物品行变化。
    防止冷物品 ID embedding 直接用全局 RNG，让导出带副作用且不可复现。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import _export_embeddings

    encoded, _, cold_features = _encoded_and_cold()
    indices, _, _ = export_note_selection(encoded, 0)
    cold_features = np.asarray(cold_features, dtype=np.float32)
    # 零特征样本也要参与：它只剩随机 ID embedding，最考验确定性。
    zero_features = np.zeros_like(cold_features)
    features = np.concatenate([cold_features, zero_features], axis=0)

    model = _build_model(encoded)
    seeds = {"a": 3, "b": 3, "c": 4}
    for name in seeds:
        (tmp_path / name).mkdir(parents=True, exist_ok=True)
    paths = [
        _export_embeddings(
            model,
            encoded,
            tmp_path / name,
            torch.device("cpu"),
            note_indices=indices,
            extra_note_features=features,
            extra_seed=seed,
        )[1]
        for name, seed in seeds.items()
    ]

    first, second, third = (np.load(path) for path in paths)
    np.testing.assert_array_equal(first, second)
    base_rows = len(indices)
    np.testing.assert_array_equal(first[:base_rows], third[:base_rows])
    assert not np.array_equal(first[base_rows:], third[base_rows:])
