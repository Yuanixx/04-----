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

    预置：schema 与 metadata 均为 fine-v2；步骤：以相同版本校验（应通过）
    再以 fine-hash-v2 校验；预期：前者返回真值、后者抛出消息含"契约"的
    ValueError。防止新旧契约制品混载。
    """
    path = _write_schema(tmp_path, contract="fine-v2")
    metadata = {
        "feature_names": ["a", "b"],
        "stats": {"num_features": 2},
        "feature_contract_version": "fine-v2",
    }

    assert _validate_feature_schema(str(path), metadata, 2, "fine-v2")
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


def _write_locked_bundle(tmp_path, contract="fine-v2", dim=2):
    """在临时目录构造一个已锁定的 bundle，返回 (目录, 清单)。"""
    from scripts.bundle_manifest import build_manifest, write_manifest

    bundle = tmp_path / "bundle"
    bundle.mkdir()
    names = ["a", "b"][:dim]
    (bundle / "feature_schema.json").write_text(
        json.dumps(
            {
                "feature_dim": dim,
                "feature_names": names,
                "feature_contract_version": contract,
            }
        ),
        encoding="utf-8",
    )
    (bundle / "artifact_metadata.json").write_text(
        json.dumps(
            {
                "model_name": "demo_fine",
                "version": "2",
                "feature_names": names,
                "stats": {"num_features": dim},
                "feature_contract_version": contract,
            }
        ),
        encoding="utf-8",
    )
    (bundle / "model.onnx").write_bytes(b"opaque-onnx")
    manifest = build_manifest(bundle)
    write_manifest(manifest, bundle / "bundle_manifest.json")
    return bundle, manifest


def test_enforce_bundle_manifest_rejects_unlocked_bundle_when_strict(
    tmp_path, monkeypatch
):
    """测试点：生产开关打开后，缺少清单的 bundle 必须拒绝加载。

    预置：空目录 + REQUIRE_BUNDLE_MANIFEST=true；步骤：调用 _enforce_bundle_manifest；
    预期：抛 ValueError 且提到清单文件名。默认允许未锁定只是开发便利，
    部署时若静默放行，制品锁定就形同虚设。
    """
    import serving.app as app_module

    monkeypatch.setattr(app_module, "REQUIRE_BUNDLE_MANIFEST", True)

    with pytest.raises(ValueError, match="bundle_manifest"):
        app_module._enforce_bundle_manifest(str(tmp_path), 2, "fine-v2")


def test_enforce_bundle_manifest_returns_digest_then_rejects_tampering(
    tmp_path, monkeypatch
):
    """测试点：已锁定 bundle 返回指纹；模型文件被替换后拒绝加载。

    预置：2 维 fine-v2 的已锁定 bundle；步骤：先校验（应返回清单指纹），
    再改写模型文件后校验（应抛错）；预期：前者等于 bundle_sha256，后者失败。
    """
    import serving.app as app_module

    bundle, manifest = _write_locked_bundle(tmp_path)
    monkeypatch.setattr(app_module, "REQUIRE_BUNDLE_MANIFEST", True)

    digest = app_module._enforce_bundle_manifest(str(bundle), 2, "fine-v2")
    assert digest == manifest["bundle_sha256"]

    (bundle / "model.onnx").write_bytes(b"tampered-onnx")
    with pytest.raises(ValueError):
        app_module._enforce_bundle_manifest(str(bundle), 2, "fine-v2")


def test_enforce_bundle_manifest_rejects_contract_drift(tmp_path, monkeypatch):
    """测试点：清单契约版本与 serving 期望不一致时必须拒绝。

    预置：锁定为 fine-v2 的 bundle；步骤：以 fine-hash-v2 期望校验；
    预期：抛 ValueError。旧契约模型即使维度相同也不能被当作新契约加载。
    """
    import serving.app as app_module

    bundle, _ = _write_locked_bundle(tmp_path)
    monkeypatch.setattr(app_module, "REQUIRE_BUNDLE_MANIFEST", True)

    with pytest.raises(ValueError, match="契约版本"):
        app_module._enforce_bundle_manifest(str(bundle), 2, "fine-hash-v2")
