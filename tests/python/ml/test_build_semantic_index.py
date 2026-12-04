"""语义索引构建的维度契约、归一化、确定性与覆盖率门禁测试。"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from scripts.baseline_data import EMBEDDING_DIM
from scripts.build_semantic_index import (
    SEMANTIC_MODEL_NAME,
    build_note_index,
    build_user_embeddings,
    compose_texts,
    fit_semantic_embeddings,
)
from scripts.embedding_store import coverage, enforce_coverage, vector_literal


def _notes(rows: int = 40) -> pd.DataFrame:
    """构造带主题结构的小型笔记表：标题/正文/类目/标签都能提供字符 n-gram。"""
    topics = (
        ("手冲咖啡入门", "水温与研磨度决定风味，先固定粉水比再调节萃取时间。", "美食", "咖啡 手冲"),
        ("城市夜跑路线", "沿江五公里，路灯充足，注意配速与补水节奏。", "运动", "跑步 夜跑"),
        ("胶片相机选择", "135 画幅便携，中画幅画质更好但成本高。", "摄影", "胶片 相机"),
    )
    records = []
    for index in range(rows):
        title, content, category, tags = topics[index % len(topics)]
        records.append(
            {
                "note_id": index + 1,
                "title": f"{title} {index}",
                "content": content,
                "category_l1": category,
                "tags": tags,
            }
        )
    return pd.DataFrame(records)


class TestTextComposition:
    """文本拼接顺序与空值处理。"""

    def test_uses_fixed_column_order(self):
        """列顺序固定，与表里的物理列顺序无关。"""
        frame = pd.DataFrame(
            [{"tags": "咖啡", "content": "研磨度", "title": "手冲"}]
        )
        assert compose_texts(frame) == ["手冲 | 研磨度 | 咖啡"]

    def test_missing_text_columns_rejected(self):
        """没有任何文本列时直接报错，避免产出全零索引。"""
        with pytest.raises(ValueError, match="文本列"):
            compose_texts(pd.DataFrame([{"note_id": 1}]))

    def test_list_tags_are_joined(self):
        """标签以列表出现时展开成空格分隔文本。"""
        frame = pd.DataFrame([{"title": "夜跑", "tags": ["跑步", "配速"]}])
        assert compose_texts(frame) == ["夜跑 | 跑步 配速"]


class TestEmbeddingContract:
    """维度、单位范数、确定性与退化语料的处理。"""

    def test_shape_and_unit_norm(self):
        """输出恒为 128 维且非零行是单位向量（余弦距离才有意义）。"""
        vectors, meta = fit_semantic_embeddings(compose_texts(_notes(30)))
        assert vectors.shape == (30, EMBEDDING_DIM)
        norms = np.linalg.norm(vectors, axis=1)
        assert np.allclose(norms, 1.0, atol=1e-5)
        assert meta["requested_dim"] == EMBEDDING_DIM
        assert meta["coverage"] == pytest.approx(1.0)

    def test_deterministic_for_same_input(self):
        """固定种子下同一输入两次构建逐位一致。"""
        texts = compose_texts(_notes(20))
        first, _ = fit_semantic_embeddings(texts)
        second, _ = fit_semantic_embeddings(texts)
        np.testing.assert_array_equal(first, second)

    def test_small_corpus_reduces_components_and_pads(self):
        """样本数少于目标维度时降低有效分量并补零，维度契约不变。"""
        vectors, meta = fit_semantic_embeddings(
            ["手冲咖啡", "夜跑路线", "胶片相机"], dim=EMBEDDING_DIM
        )
        assert vectors.shape == (3, EMBEDDING_DIM)
        assert meta["effective_components"] < EMBEDDING_DIM
        # 补零列的范数贡献为 0：非零分量只在有效维度内。
        assert np.allclose(np.linalg.norm(vectors[:, meta["effective_components"] :], axis=1), 0.0)

    def test_empty_row_stays_zero_and_lowers_coverage(self):
        """无文本行保持零向量，覆盖率如实下降而不是被补齐成 1.0。"""
        texts = ["手冲咖啡 研磨度", "城市夜跑 配速", ""]
        vectors, meta = fit_semantic_embeddings(texts)
        assert np.allclose(vectors[2], 0.0)
        assert meta["coverage"] == pytest.approx(2 / 3, abs=1e-6)

    def test_empty_input_rejected(self):
        """空文本直接拒绝。"""
        with pytest.raises(ValueError):
            fit_semantic_embeddings([])

    def test_invalid_ngram_range_rejected(self):
        """n-gram 区间非法时报错。"""
        with pytest.raises(ValueError):
            fit_semantic_embeddings(["abc"], ngram_min=4, ngram_max=2)


class TestNoteIndex:
    """主键校验与清单元数据。"""

    def test_manifest_records_model_and_keys(self):
        """清单必须带上模型名/版本、主键列与覆盖率。"""
        index = build_note_index(_notes(12))
        assert index.manifest["schema"] == "semantic-index-v1"
        assert index.manifest["model_name"] == SEMANTIC_MODEL_NAME
        assert index.manifest["key_column"] == "note_id"
        assert index.manifest["rows"] == 12
        assert len(index.keys) == index.vectors.shape[0]
        assert index.keys[0] == "1"

    def test_duplicate_keys_rejected(self):
        """重复主键会让 upsert 结果不确定，必须提前拒绝。"""
        frame = _notes(4)
        frame.loc[1, "note_id"] = frame.loc[0, "note_id"]
        with pytest.raises(ValueError, match="重复"):
            build_note_index(frame)

    def test_missing_key_column_rejected(self):
        """缺主键列时报错。"""
        with pytest.raises(ValueError, match="主键列"):
            build_note_index(_notes(3).drop(columns=["note_id"]))


class TestUserEmbeddings:
    """用户向量聚合口径。"""

    def test_mean_of_positive_notes_only(self):
        """只聚合正反馈笔记；view 曝光不参与，向量为单位长度。"""
        note_vectors = {
            "1": np.array([1.0, 0.0], dtype=np.float32),
            "2": np.array([0.0, 1.0], dtype=np.float32),
        }
        interactions = pd.DataFrame(
            [
                {"user_id": 7, "note_id": 1, "event_type": "like"},
                {"user_id": 7, "note_id": 2, "event_type": "collect"},
                {"user_id": 7, "note_id": 2, "event_type": "view"},
                {"user_id": 8, "note_id": 2, "event_type": "view"},
            ]
        )
        users, vectors, stats = build_user_embeddings(
            interactions, note_vectors, dim=2
        )
        assert users == ["7"]
        assert stats["users"] == 1
        norm = float(np.linalg.norm(vectors[0]))
        assert norm == pytest.approx(1.0, abs=1e-6)

    def test_duplicate_interactions_counted_once(self):
        """同一用户对同一笔记的重复互动只算一次，避免重度行为主导向量。"""
        note_vectors = {"1": np.array([1.0, 0.0], dtype=np.float32)}
        interactions = pd.DataFrame(
            [
                {"user_id": 7, "note_id": 1, "event_type": "like"},
                {"user_id": 7, "note_id": 1, "event_type": "comment"},
            ]
        )
        _, _, stats = build_user_embeddings(interactions, note_vectors, dim=2)
        assert stats["matched_events"] == 1

    def test_missing_columns_rejected(self):
        """缺列时报错。"""
        with pytest.raises(ValueError, match="event_type"):
            build_user_embeddings(
                pd.DataFrame([{"user_id": 1, "note_id": 2}]), {}, dim=2
            )

    def test_no_positive_events_returns_empty(self):
        """没有正反馈时返回空结果而不是抛错。"""
        users, vectors, stats = build_user_embeddings(
            pd.DataFrame([{"user_id": 1, "note_id": 2, "event_type": "view"}]),
            {"2": np.array([1.0, 0.0], dtype=np.float32)},
            dim=2,
        )
        assert users == []
        assert vectors.shape == (0, 2)
        assert stats["users"] == 0


class TestGates:
    """覆盖率门禁与向量字面量。"""

    def test_coverage_computation(self):
        """覆盖率按非零行占比计算。"""
        vectors = np.array([[1.0, 0.0], [0.0, 0.0], [0.5, 0.5]], dtype=np.float32)
        assert coverage(vectors) == pytest.approx(2 / 3)
        assert coverage(np.zeros((0, 4), dtype=np.float32)) == 0.0

    def test_coverage_gate_rejects_low_coverage(self):
        """低于门禁抛错，阻止写入污染索引。"""
        enforce_coverage(0.96, 0.95)
        enforce_coverage(0.95, 0.95)
        with pytest.raises(ValueError, match="覆盖率"):
            enforce_coverage(0.5, 0.95)

    def test_vector_literal_format(self):
        """pgvector 字面量固定 6 位小数并带方括号。"""
        assert vector_literal([1.0, 0.1234567]) == "[1.000000,0.123457]"
