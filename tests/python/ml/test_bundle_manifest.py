"""模型 bundle 清单的契约测试：锁定「同一 bundle 指纹唯一、任何改动都能被发现」。

这组用例保护的是一条发布纪律：serving 只愿意加载与训练产出逐字节一致的模型。
一旦清单生成不确定、或校验漏掉「多余文件/清单被改写」，服务就可能加载被替换过的
制品，而所有 schema 校验仍然通过。
"""

from __future__ import annotations

import json

import pytest

from scripts.bundle_manifest import (
    BUNDLE_MANIFEST_FILE,
    build_manifest,
    read_contract,
    verify_manifest,
    write_manifest,
)


def make_bundle(
    tmp_path,
    *,
    dim: int = 3,
    contract: str | None = "fine-v2",
    model_bytes: bytes = b"opaque-model-bytes",
):
    """构造最小可加载 bundle：schema + metadata + 一个模型文件。"""
    bundle = tmp_path / "bundle"
    bundle.mkdir()
    names = [f"f{index}" for index in range(dim)]
    schema = {"feature_dim": dim, "feature_names": names}
    metadata = {
        "model_name": "demo_fine",
        "version": "7",
        "feature_names": names,
        "stats": {"num_features": dim},
    }
    if contract is not None:
        schema["feature_contract_version"] = contract
        metadata["feature_contract_version"] = contract
    (bundle / "feature_schema.json").write_text(
        json.dumps(schema), encoding="utf-8"
    )
    (bundle / "artifact_metadata.json").write_text(
        json.dumps(metadata), encoding="utf-8"
    )
    (bundle / "model.bin").write_bytes(model_bytes)
    return bundle


def lock(bundle, **kwargs):
    """生成清单并落盘，返回清单 dict。"""
    manifest = build_manifest(bundle, **kwargs)
    write_manifest(manifest, bundle / BUNDLE_MANIFEST_FILE)
    return manifest


def test_build_manifest_records_files_and_contract(tmp_path):
    """测试点：清单必须覆盖全部文件、带上契约与模型版本。

    预置：3 维 bundle（一个模型文件 + 两个契约文件）；步骤：build_manifest；
    预期：files 三条按路径升序、契约维度/版本正确、bundle_sha256 为 64 位十六进制。
    """
    bundle = make_bundle(tmp_path)

    manifest = build_manifest(bundle)

    assert [entry["path"] for entry in manifest["files"]] == [
        "artifact_metadata.json",
        "feature_schema.json",
        "model.bin",
    ]
    assert manifest["contract"]["feature_dim"] == 3
    assert manifest["contract"]["feature_contract_version"] == "fine-v2"
    assert manifest["model"] == {"name": "demo_fine", "version": "7"}
    assert len(manifest["bundle_sha256"]) == 64


def test_manifest_is_byte_deterministic(tmp_path):
    """测试点：同一 bundle 重复生成必须逐字节一致。

    预置：同样的 bundle；步骤：生成两次并分别写文件取 sha256；
    预期：两次内容与指纹完全相同。否则每次发布的指纹都不同，无法与训练 run 对账。
    """
    bundle = make_bundle(tmp_path)

    first = lock(bundle)
    first_bytes = (bundle / BUNDLE_MANIFEST_FILE).read_bytes()
    second = lock(bundle)
    second_bytes = (bundle / BUNDLE_MANIFEST_FILE).read_bytes()

    assert first == second
    assert first_bytes == second_bytes


def test_verify_accepts_intact_bundle(tmp_path):
    """测试点：未改动的 bundle 在维度/契约匹配时必须通过。

    预置：已锁定的 3 维 fine-v2 bundle；步骤：verify_manifest(expected_dim=3,
    expected_contract="fine-v2")；预期：返回清单且 bundle_sha256 与生成时一致。
    """
    bundle = make_bundle(tmp_path)
    manifest = lock(bundle)

    verified = verify_manifest(
        bundle, expected_dim=3, expected_contract="fine-v2"
    )

    assert verified["bundle_sha256"] == manifest["bundle_sha256"]


def test_verify_rejects_modified_model_file(tmp_path):
    """测试点：模型文件被改动后必须校验失败。

    预置：锁定后向模型文件追加一个字节；步骤：verify；预期：抛 ValueError 且提到哈希。
    """
    bundle = make_bundle(tmp_path)
    lock(bundle)
    # 与原始内容等长，确保触发的是一条哈希校验而不是「大小不一致」的短路。
    (bundle / "model.bin").write_bytes(b"opaque-model-byteX")

    with pytest.raises(ValueError, match="哈希"):
        verify_manifest(bundle)


def test_verify_rejects_extra_file(tmp_path):
    """测试点：目录里多出未登记文件（例如被塞进旧 schema）必须失败。

    预置：锁定后新增 stale_schema.json；步骤：verify；预期：抛 ValueError 且提到文件集合。
    """
    bundle = make_bundle(tmp_path)
    lock(bundle)
    (bundle / "stale_schema.json").write_text("{}", encoding="utf-8")

    with pytest.raises(ValueError, match="文件集合"):
        verify_manifest(bundle)


def test_verify_rejects_missing_file(tmp_path):
    """测试点：清单登记的文件被删除后必须失败。

    预置：锁定后删除 metadata；步骤：verify；预期：抛 ValueError 且提到文件集合。
    """
    bundle = make_bundle(tmp_path)
    lock(bundle)
    (bundle / "artifact_metadata.json").unlink()

    with pytest.raises(ValueError, match="文件集合"):
        verify_manifest(bundle)


def test_verify_rejects_contract_mismatch(tmp_path):
    """测试点：bundle 契约版本与调用方期望不一致时必须拒绝。

    预置：fine-v2 的 bundle；步骤：以 expected_contract="fine-hash-v2" 校验；
    预期：抛 ValueError 且提到契约版本。防止旧契约模型被当成新契约加载。
    """
    bundle = make_bundle(tmp_path)
    lock(bundle)

    with pytest.raises(ValueError, match="契约版本"):
        verify_manifest(bundle, expected_contract="fine-hash-v2")

    with pytest.raises(ValueError, match="契约维度"):
        verify_manifest(bundle, expected_dim=500)


def test_verify_rejects_rewritten_manifest(tmp_path):
    """测试点：清单本身被改写（例如把版本号改高）必须失败。

    预置：锁定后把 model.version 改成 8 且不重算 bundle_sha256；步骤：直接传入清单校验；
    预期：抛 ValueError 且提到 bundle_sha256。否则改一行 JSON 就能绕过制品锁定。
    """
    bundle = make_bundle(tmp_path)
    manifest = lock(bundle)
    tampered = json.loads(json.dumps(manifest))
    tampered["model"]["version"] = "8"

    with pytest.raises(ValueError, match="bundle_sha256"):
        verify_manifest(bundle, tampered)


def test_read_contract_rejects_feature_name_mismatch(tmp_path):
    """测试点：schema 与 metadata 的特征名称顺序不一致时必须拒绝。

    预置：metadata 的 feature_names 倒序；步骤：read_contract；
    预期：抛 ValueError。名称顺序错位会让模型用错列推理，且数值上不会报错。
    """
    bundle = make_bundle(tmp_path, dim=3)
    metadata = json.loads(
        (bundle / "artifact_metadata.json").read_text(encoding="utf-8")
    )
    metadata["feature_names"] = list(reversed(metadata["feature_names"]))
    (bundle / "artifact_metadata.json").write_text(
        json.dumps(metadata), encoding="utf-8"
    )

    with pytest.raises(ValueError, match="特征名称"):
        read_contract(bundle)


def test_build_manifest_requires_core_contract_files(tmp_path):
    """测试点：缺少 feature_schema/artifact_metadata 时不得生成清单。

    预置：删除 artifact_metadata.json；步骤：build_manifest；
    预期：抛 ValueError。没有 metadata 的 bundle 无法证明来源，不能算已锁定。
    """
    bundle = make_bundle(tmp_path)
    (bundle / "artifact_metadata.json").unlink()

    with pytest.raises(ValueError):
        build_manifest(bundle)


def test_read_contract_accepts_version_on_only_one_side(tmp_path):
    """测试点：契约版本只写在 schema（或只写在 metadata）时按现有的一侧记录。

    预置：仅 schema 带 coarse-v1、metadata 不带（历史粗排制品的真实形态）；
    步骤：read_contract；预期：返回 coarse-v1 而不是报错。两边都写且不一致时
    仍必须报错——那说明文件来自不同次训练。
    """
    bundle = make_bundle(tmp_path, contract=None)
    schema = json.loads(
        (bundle / "feature_schema.json").read_text(encoding="utf-8")
    )
    schema["feature_contract_version"] = "coarse-v1"
    (bundle / "feature_schema.json").write_text(
        json.dumps(schema), encoding="utf-8"
    )

    assert read_contract(bundle)["feature_contract_version"] == "coarse-v1"

    metadata = json.loads(
        (bundle / "artifact_metadata.json").read_text(encoding="utf-8")
    )
    metadata["feature_contract_version"] = "fine-v2"
    (bundle / "artifact_metadata.json").write_text(
        json.dumps(metadata), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="契约版本"):
        read_contract(bundle)
