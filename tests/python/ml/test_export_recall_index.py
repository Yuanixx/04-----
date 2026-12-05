"""召回空间导出的契约测试：主键对齐、维度门禁、覆盖率门禁、清单指纹与 dry-run。

测试只覆盖纯计算与文件 IO：不连数据库、不训练模型。写库路径由 CI 的真实例
验收脚本（tests/acceptance/recall）覆盖，避免用 mock 假装验证过 SQL。
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from scripts.baseline_data import EMBEDDING_DIM
from scripts.export_recall_index import (
    MANIFEST_SCHEMA_VERSION,
    align_vectors,
    l2_normalize,
    load_bundle,
    main,
)


def _write_bundle(
    root: Path,
    *,
    note_ids: list[int] | None = None,
    user_ids: list[int] | None = None,
    note_dim: int = EMBEDDING_DIM,
    user_vectors: np.ndarray | None = None,
    note_mapping: dict[str, int] | None = None,
) -> Path:
    """在临时目录写入一份最小训练 bundle（npy + id_mapping.json）。"""
    note_ids = note_ids or [1, 2, 3]
    user_ids = user_ids or [1]
    rng = np.random.default_rng(7)
    notes = rng.normal(size=(len(note_ids), note_dim)).astype(np.float32)
    users = (
        rng.normal(size=(len(user_ids), EMBEDDING_DIM)).astype(np.float32)
        if user_vectors is None
        else user_vectors
    )
    root.mkdir(parents=True, exist_ok=True)
    np.save(root / "note_embeddings.npy", notes)
    np.save(root / "user_embeddings.npy", users)
    mapping = {
        "user_id_to_idx": {str(uid): index for index, uid in enumerate(user_ids)},
        "note_id_to_idx": (
            note_mapping
            if note_mapping is not None
            else {str(nid): index for index, nid in enumerate(note_ids)}
        ),
        "embedding_dim": note_dim,
    }
    (root / "id_mapping.json").write_text(
        json.dumps(mapping, ensure_ascii=False), encoding="utf-8"
    )
    return root


class TestAlignment:
    """主键还原：索引顺序决定行序，映射本身无序。"""

    def test_orders_rows_by_index(self):
        """映射键乱序时仍按索引升序还原主键。"""
        vectors = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
        ids, ordered = align_vectors({"30": 1, "10": 0}, vectors, label="note")
        assert ids == [10, 30]
        assert ordered is vectors

    def test_rejects_non_contiguous_index(self):
        """索引出现空洞说明 bundle 被改过，宁可报错也不猜行序。"""
        vectors = np.zeros((2, 2), dtype=np.float32)
        with pytest.raises(ValueError, match="连续排列"):
            align_vectors({"1": 0, "2": 2}, vectors, label="note")

    def test_rejects_row_count_mismatch(self):
        """映射长度与向量行数不一致时直接失败。"""
        with pytest.raises(ValueError, match="不一致"):
            align_vectors({"1": 0, "2": 1}, np.zeros((1, 2), dtype=np.float32), label="note")

    def test_rejects_non_positive_primary_key(self):
        """数据库主键必须为正整数，0/负数说明导出源不是真实笔记 ID。"""
        with pytest.raises(ValueError, match="正整数"):
            align_vectors({"0": 0}, np.zeros((1, 2), dtype=np.float32), label="note")

    def test_allows_zero_based_ids_only_when_explicitly_enabled(self):
        """离线研究数据的 0-based 主键需要显式开关；默认仍拒绝，负数永远拒绝。"""
        vectors = np.zeros((2, 2), dtype=np.float32)
        ids, _ = align_vectors(
            {"0": 0, "1": 1}, vectors, label="user", allow_zero=True
        )
        assert ids == [0, 1]
        with pytest.raises(ValueError, match="正整数"):
            align_vectors({"0": 0, "1": 1}, vectors, label="user")
        with pytest.raises(ValueError, match="正整数"):
            align_vectors(
                {"-1": 0}, np.zeros((1, 2), dtype=np.float32), label="user", allow_zero=True
            )


class TestBundle:
    """bundle 读取：维度契约、归一化与可追溯指纹。"""

    def test_normalises_rows_and_records_fingerprints(self, tmp_path: Path):
        """导出的向量逐行单位化，同时记录三个输入文件的 SHA256。"""
        bundle = load_bundle(_write_bundle(tmp_path / "bundle"))

        assert bundle.embedding_dim == EMBEDDING_DIM
        assert bundle.note_ids == [1, 2, 3]
        assert bundle.user_ids == [1]
        norms = np.linalg.norm(bundle.note_vectors, axis=1)
        assert np.allclose(norms, 1.0, atol=1e-6)
        assert set(bundle.source_files) == {
            "user_embeddings.npy",
            "note_embeddings.npy",
            "id_mapping.json",
        }
        assert all(len(digest) == 64 for digest in bundle.source_files.values())

    def test_rejects_wrong_dimension(self, tmp_path: Path):
        """维度不等于 128 时必须在写库前失败，避免违反 pgvector 列约束。"""
        with pytest.raises(ValueError, match="契约"):
            load_bundle(_write_bundle(tmp_path / "bundle", note_dim=64))

    def test_rejects_missing_file(self, tmp_path: Path):
        """缺少 id_mapping.json 时给出明确文件级错误。"""
        bundle = _write_bundle(tmp_path / "bundle")
        (bundle / "id_mapping.json").unlink()
        with pytest.raises(ValueError, match="id_mapping.json"):
            load_bundle(bundle)

    def test_l2_normalize_keeps_zero_rows_zero(self):
        """零向量保持为零：没有表征的物料不应被伪造成单位向量。"""
        vectors = np.array([[3.0, 4.0], [0.0, 0.0]], dtype=np.float32)
        normalized = l2_normalize(vectors)
        assert np.allclose(normalized[0], [0.6, 0.8], atol=1e-6)
        assert np.array_equal(normalized[1], np.zeros(2, dtype=np.float32))


class TestCli:
    """CLI：dry-run 只产出清单，覆盖率不足时拒绝继续。"""

    def test_dry_run_writes_manifest_without_database(self, tmp_path: Path):
        """dry-run 不连数据库，仍产出可归档清单与统计口径。"""
        bundle = _write_bundle(tmp_path / "bundle", note_ids=[1, 2, 3, 4], user_ids=[1, 2])
        output = tmp_path / "out"

        code = main(
            ["--bundle", str(bundle), "--dry-run", "--output-dir", str(output)]
        )

        assert code == 0
        manifest = json.loads((output / "recall_manifest.json").read_text(encoding="utf-8"))
        assert manifest["schema"] == MANIFEST_SCHEMA_VERSION
        assert manifest["model_name"] == "two-tower-v1"
        assert manifest["model_version"] == "1"
        assert manifest["rows"] == {"notes": 4, "users": 2}
        assert manifest["coverage"]["min_required"] == 0.95
        assert manifest["persisted"] == {"notes": 0, "users": 0}
        assert manifest["note_ids"] == {"min": 1, "max": 4}

    def test_rejects_bundle_below_coverage_gate(self, tmp_path: Path):
        """全零用户向量代表模型没产出表征，必须被门禁拦下而不是写进库。"""
        bundle = _write_bundle(
            tmp_path / "bundle",
            user_ids=[1, 2],
            user_vectors=np.zeros((2, EMBEDDING_DIM), dtype=np.float32),
        )
        with pytest.raises(ValueError, match="覆盖率"):
            main(["--bundle", str(bundle), "--dry-run"])
