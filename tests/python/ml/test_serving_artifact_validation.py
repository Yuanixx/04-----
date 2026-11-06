"""服务模型 artifact schema 校验测试，覆盖维度/顺序/版本 fail-closed。"""

import json

import numpy as np
import pytest
from fastapi import HTTPException

from serving.app import MAX_BATCH_SIZE, _validate_feature_schema, _validate_features


def _write_schema(tmp_path, dim=2, names=None, contract=None):
    """在 pytest 临时目录写最小 schema，按需加入版本字段并返回路径。"""
    path = tmp_path / "feature_schema.json"
    schema = {"feature_dim": dim, "feature_names": names or ["a", "b"]}
    if contract is not None:
        schema["feature_contract_version"] = contract
    path.write_text(
        json.dumps(schema),
        encoding="utf-8",
    )
    return path


def test_feature_schema_accepts_exact_metadata_contract(tmp_path):
    """测试点：schema 与 metadata 的维度/名称/统计完全一致时应放行。

    预置：2 维 schema（a,b）与匹配的 metadata；步骤：调用校验函数；预期：
    返回解析后的 schema 且 feature_dim=2。
    """
    path = _write_schema(tmp_path)
    metadata = {"feature_names": ["a", "b"], "stats": {"num_features": 2}}

    assert _validate_feature_schema(str(path), metadata, 2)["feature_dim"] == 2


@pytest.mark.parametrize(
    ("metadata", "expected_dim"),
    [
        ({"feature_names": ["a", "b"], "stats": {"num_features": 2}}, 3),
        ({"feature_names": ["b", "a"], "stats": {"num_features": 2}}, 2),
        ({"feature_names": ["a", "b"], "stats": {"num_features": 3}}, 2),
    ],
)
def test_feature_schema_rejects_dimension_or_order_mismatch(
    tmp_path, metadata, expected_dim
):
    """测试点：请求维度、名称顺序或 metadata 统计任一不一致都应 fail-closed。

    预置：参数化三组错位 metadata（维度 3、名称倒序、统计 3）；步骤：逐一
    调用校验；预期：全部抛 ValueError。防止模型以错位特征静默推理。
    """
    path = _write_schema(tmp_path)

    with pytest.raises(ValueError):
        _validate_feature_schema(str(path), metadata, expected_dim)


def test_feature_schema_is_required(tmp_path):
    """测试点：schema 文件缺失时应明确报错，模型不得进入就绪态。

    预置：不存在的 schema 路径；步骤：调用校验函数；预期：抛出消息含"缺少"
    的 ValueError。fail-closed 优于带默认值继续服务。
    """
    with pytest.raises(ValueError, match="缺少"):
        _validate_feature_schema(
            str(tmp_path / "missing.json"),
            {"feature_names": ["a", "b"]},
            2,
        )


def test_feature_schema_requires_matching_version_when_configured(tmp_path):
    """测试点：配置契约版本时 schema 与 metadata 必须同时匹配该版本。

    预置：schema 与 metadata 均为 fine-hash-v1；步骤：以相同版本校验（应通过）
    再以 fine-hash-v2 校验；预期：前者返回真值、后者抛出消息含"契约"的
    ValueError。防止新旧契约制品混载。
    """
    path = _write_schema(tmp_path, contract="fine-hash-v1")
    metadata = {
        "feature_names": ["a", "b"],
        "stats": {"num_features": 2},
        "feature_contract_version": "fine-hash-v1",
    }

    assert _validate_feature_schema(str(path), metadata, 2, "fine-hash-v1")
    with pytest.raises(ValueError, match="契约"):
        _validate_feature_schema(str(path), metadata, 2, "fine-hash-v2")


def test_validate_features_rejects_oversized_batch():
    """测试点：batch 超过 4096 行应以 400 拒绝。

    预置：MAX_BATCH_SIZE+1 行的全零特征；步骤：调用 _validate_features 捕获
    HTTPException；预期：状态码 400 且 detail 提及 batch。防止超大请求拖垮
    推理服务。
    """
    features = np.zeros((MAX_BATCH_SIZE + 1, 2), dtype=np.float32)

    with pytest.raises(HTTPException) as exc:
        _validate_features(features, 2, "粗排")
    assert exc.value.status_code == 400
    assert "batch" in exc.value.detail


def test_validate_features_accepts_max_batch_size():
    """测试点：batch 恰好等于上限时应放行，不误伤合法批量。

    预置：MAX_BATCH_SIZE 行、2 维特征；步骤：调用校验函数；预期：正常返回
    不抛错（边界值语义）。
    """
    features = np.zeros((MAX_BATCH_SIZE, 2), dtype=np.float32)

    _validate_features(features, 2, "粗排")  # 不应抛错


def test_validate_features_rejects_wrong_dim_before_batch_check():
    """测试点：维度错误应优先于 batch 上限报错，保持既有 400 语义。

    预置：MAX_BATCH_SIZE+1 行但 3 维（同时触发两个错误条件）；步骤：调用
    校验并检查异常消息；预期：状态码 400 且 detail 提及"维度"而非 batch。
    锁定校验顺序防止错误信息误导排障。
    """
    features = np.zeros((MAX_BATCH_SIZE + 1, 3), dtype=np.float32)

    with pytest.raises(HTTPException) as exc:
        _validate_features(features, 2, "粗排")
    assert exc.value.status_code == 400
    assert "维度" in exc.value.detail
