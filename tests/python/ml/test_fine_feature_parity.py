"""精排 fine-v2 跨语言 golden 契约测试，固定 500 维特征顺序与 450 维真实扩展。"""

import json
from pathlib import Path

import numpy as np
import pandas as pd

from scripts.baseline_data import (
    COARSE_CONTRACT_VERSION,
    COARSE_DIM,
    FINE_CONTRACT_VERSION,
    FINE_DIM,
    FINE_FEATURE_NAMES,
    build_coarse_feature_frame,
    build_fine_extension,
    build_fine_feature_frame,
)


REPO_ROOT = Path(__file__).resolve().parents[3]
CONTRACT_PATH = (
    REPO_ROOT / "backend/ts-app/src/recommend/feature-contracts/fine-v2.json"
)
REAL_FINE_SCHEMA_PATH = REPO_ROOT / "ml/models/integration/dcnv2/feature_schema.json"


def _contract() -> dict:
    """读取 fine-v2 的范围、输入结构与 golden 扩展契约。"""
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def test_canonical_contract_ranges_names_and_real_schema():
    """测试点：fine-v2 契约的六个分组应连续覆盖 50D 之后的 450 维扩展。

    预置：仓库内 fine-v2 JSON 契约（可选：本地真实 ONNX schema）；步骤：
    沿 ranges 累计起点并重建扩展名序列；预期：起止无缝衔接、总宽 500、父契约
    版本一致、分组声明真实特征、FINE_FEATURE_NAMES 后缀与重建序列相同。
    本地工件存在时同步核对其维度/名称/版本。
    """
    contract = _contract()
    extension_names: list[str] = []
    next_start = COARSE_DIM
    for feature_range in contract["ranges"]:
        assert feature_range["start"] == next_start
        extension_names.extend(
            f"{feature_range['prefix']}_{index}"
            for index in range(feature_range["count"])
        )
        next_start += feature_range["count"]

    assert contract["contract_version"] == FINE_CONTRACT_VERSION
    assert contract["parent_contract_version"] == COARSE_CONTRACT_VERSION
    assert contract["feature_dim"] == FINE_DIM == 500
    assert contract["extension_offset"] == COARSE_DIM == 50
    assert contract["real_features"] is True
    assert next_start == FINE_DIM
    assert FINE_FEATURE_NAMES[COARSE_DIM:] == extension_names

    if REAL_FINE_SCHEMA_PATH.is_file():
        real_schema = json.loads(REAL_FINE_SCHEMA_PATH.read_text(encoding="utf-8"))
        assert real_schema["feature_dim"] == FINE_DIM
        assert real_schema["feature_names"] == FINE_FEATURE_NAMES
        assert real_schema["feature_contract_version"] == FINE_CONTRACT_VERSION


def test_python_matches_every_canonical_extension_golden_value():
    """测试点：450D 扩展特征应与契约 golden 值逐维一致。

    预置：contract 内全部 golden_cases（完整在线快照）；步骤：直接以快照调用
    ``build_fine_extension``；预期：float32 逐位相等。该用例锁定的是纯公式层：
    用户/笔记统计、标签桶、类目身份、行为序列与时间上下文任一处漂移都会失败。
    """
    contract = _contract()
    assert len(contract["golden_cases"]) >= 3
    for golden_case in contract["golden_cases"]:
        actual = np.asarray(build_fine_extension(golden_case), dtype=np.float32)
        expected = np.asarray(golden_case["expected_extension"], dtype=np.float32)
        assert expected.shape == (FINE_DIM - COARSE_DIM,)
        np.testing.assert_array_equal(actual, expected, err_msg=golden_case["name"])


def test_frame_keeps_coarse_prefix_and_normalized_real_extension():
    """测试点：训练帧前 50 维必须等于 coarse-v1，扩展段落在 [0,1] 且不是常量占位。

    预置：两用户多笔记的曝光/点击序列；步骤：分别构造 coarse 与 fine 帧；
    预期：前缀逐列全等、扩展段取值合法、活跃用户行存在非零统计特征。
    """
    rows = [
        {
            "user_id": "1",
            "note_id": "10",
            "event_type": "click",
            "timestamp": 1_700_000_000 + index * 60,
            "category_id": "3",
            "author_id": "9",
        }
        for index in range(6)
    ] + [
        {
            "user_id": "2",
            "note_id": "11",
            "event_type": "view",
            "timestamp": 1_700_000_500,
            "category_id": "4",
            "author_id": "9",
        }
    ]
    frame = pd.DataFrame(rows)

    coarse = build_coarse_feature_frame(frame)
    fine = build_fine_feature_frame(frame)

    assert fine.shape == (len(rows), FINE_DIM)
    assert fine.dtypes.eq(np.float32).all()
    np.testing.assert_array_equal(
        fine.iloc[:, :COARSE_DIM].to_numpy(), coarse.to_numpy()
    )
    extension = fine.iloc[:, COARSE_DIM:].to_numpy()
    assert extension.min() >= 0.0
    assert extension.max() <= 1.0
    assert extension.max() > 0.0
