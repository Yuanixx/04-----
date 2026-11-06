"""粗排 coarse-v1 跨语言 golden 契约测试，不启动后端进程。"""

import json
from pathlib import Path

import numpy as np

from scripts.baseline_data import (
    COARSE_CONTRACT_VERSION,
    COARSE_DIM,
    COARSE_FEATURE_NAMES,
    build_coarse_feature_values,
)


REPO_ROOT = Path(__file__).resolve().parents[3]
CONTRACT_PATH = (
    REPO_ROOT / "backend/ts-app/src/recommend/feature-contracts/coarse-v1.json"
)
REAL_XGB_SCHEMA_PATH = REPO_ROOT / "ml/models/integration/xgb/feature_schema.json"


def _contract() -> dict:
    """读取仓库唯一 coarse-v1 JSON 契约；解析失败应直接使测试失败。"""
    return json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))


def test_canonical_contract_names_formulas_defaults_and_real_schema():
    """测试点：coarse-v1 契约应满足 50D 索引/名称/公式/默认值四重完整性。

    预置：仓库唯一 coarse-v1 JSON 契约（可选：本地真实 XGBoost schema）；步骤：
    逐项断言版本号、维度、索引连续性、公式非空、名称序与 defaults 数量；预期：
    全部通过，且本机存在集成工件时 schema 维度与名称同步一致。跨语言一致性
    由双方共同消费的 golden 契约保证，不启动后端进程。
    """
    contract = _contract()
    features = contract["features"]
    names = [feature["name"] for feature in features]

    assert contract["contract_version"] == COARSE_CONTRACT_VERSION
    assert contract["feature_dim"] == COARSE_DIM == 50
    assert [feature["index"] for feature in features] == list(range(COARSE_DIM))
    assert all(feature["formula"] for feature in features)
    assert names == COARSE_FEATURE_NAMES
    assert len(contract["defaults"]) >= 10

    # 真实 bundle 按约定被 Git 忽略；本机若已准备集成工件就顺便核对，否则保持新 CI checkout
    # 也能运行的 canonical 契约测试，不把本地制品当作必需依赖。
    if REAL_XGB_SCHEMA_PATH.is_file():
        real_schema = json.loads(REAL_XGB_SCHEMA_PATH.read_text(encoding="utf-8"))
        assert real_schema["feature_dim"] == COARSE_DIM
        assert real_schema["feature_names"] == names


def test_python_matches_every_canonical_golden_value():
    """测试点：Python coarse builder 对每个 golden 用例应与契约期望值一致。

    预置：契约内全部 golden_cases（输入+期望 50 维输出）；步骤：逐条构建特征
    并做 float32 逐位与 float64 1e-10 双重比较；预期：全部通过。float32 逐位
    相等发现索引漂移，float64 容差发现公式漂移。
    """
    contract = _contract()
    for golden_case in contract["golden_cases"]:
        actual = np.asarray(
            build_coarse_feature_values(golden_case["input"]), dtype=np.float64
        )
        expected = np.asarray(golden_case["expected"], dtype=np.float64)
        assert actual.shape == expected.shape == (COARSE_DIM,)
        np.testing.assert_array_equal(
            actual.astype(np.float32), expected.astype(np.float32)
        )
        np.testing.assert_allclose(
            actual,
            expected,
            rtol=0.0,
            atol=1.0e-10,
            err_msg=golden_case["name"],
        )
