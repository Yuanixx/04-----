"""精排 fine-hash-v1 跨语言 golden 契约测试，固定 500 维特征顺序。"""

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
    build_fine_feature_frame,
)


REPO_ROOT = Path(__file__).resolve().parents[3]
CONTRACT_PATH = (
    REPO_ROOT / "backend/ts-app/src/recommend/feature-contracts/fine-hash-v1.json"
)
REAL_FINE_SCHEMA_PATH = REPO_ROOT / "ml/models/integration/dcnv2/feature_schema.json"


def _contract() -> dict:
    """读取 fine-hash-v1 的范围与 golden 扩展特征契约。"""
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def test_canonical_contract_ranges_names_and_real_schema():
    """测试点：fine-hash-v1 契约的范围应连续覆盖 50D 之后的 450 维扩展。

    预置：仓库内 fine-hash-v1 JSON 契约（可选：本地真实 ONNX schema）；步骤：
    沿 ranges 累计起点并重建扩展名序列；预期：起止无缝衔接、总宽 500、父契约
    版本一致、FINE_FEATURE_NAMES 后缀与重建序列相同。本地工件存在时同步核对
    其维度/名称/版本。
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
    assert next_start == FINE_DIM
    assert FINE_FEATURE_NAMES[COARSE_DIM:] == extension_names

    if REAL_FINE_SCHEMA_PATH.is_file():
        real_schema = json.loads(REAL_FINE_SCHEMA_PATH.read_text(encoding="utf-8"))
        assert real_schema["feature_dim"] == FINE_DIM
        assert real_schema["feature_names"] == FINE_FEATURE_NAMES
        assert real_schema["feature_contract_version"] == FINE_CONTRACT_VERSION


def test_python_matches_every_canonical_extension_golden_value():
    """测试点：450D 哈希扩展特征应与契约 golden 值逐维一致。

    预置：golden_cases 驱动的最小交互行；步骤：构建精排特征帧并切片比较
    第 50 列之后的扩展区间；预期：float32 逐位相等。前 50D 由 coarse 契约
    单独覆盖，本用例专防哈希区间/前缀/偏移的跨语言漂移。
    """
    contract = _contract()
    rows = [
        {
            "user_id": case["user_id"],
            "note_id": case["note_id"],
            "event_type": "view",
            "timestamp": 1_700_000_000 + index,
        }
        for index, case in enumerate(contract["golden_cases"])
    ]

    actual = build_fine_feature_frame(pd.DataFrame(rows)).to_numpy(dtype=np.float32)
    for row_index, golden_case in enumerate(contract["golden_cases"]):
        expected = np.asarray(golden_case["expected_extension"], dtype=np.float32)
        assert expected.shape == (FINE_DIM - COARSE_DIM,)
        np.testing.assert_array_equal(
            actual[row_index, COARSE_DIM:],
            expected,
            err_msg=golden_case["name"],
        )
