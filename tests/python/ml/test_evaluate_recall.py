"""离线召回评估的口径测试：时间切分不泄漏、已见剔除、指标数学与门禁语义。

用 6 维以内的可控向量构造“模型必中、热度基线必偏”的小场景，
断言的是评估逻辑本身，而不是训练效果——后者由 CI 的真实训练产物给出。
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from scripts.evaluate_recall import (
    build_eval_sets,
    check_gates,
    evaluate,
    main,
    ndcg_at_k,
    rank_items,
    recall_at_k,
)

DIM = 128


def _unit(direction: int) -> np.ndarray:
    """构造第 direction 个维度为 1 的单位向量，便于精确控制余弦排序。"""
    vector = np.zeros(DIM, dtype=np.float32)
    vector[direction] = 1.0
    return vector


def _write_bundle(root: Path) -> Path:
    """写入 3 条笔记 / 2 个用户的极小 bundle：note1→e0、note2→e1、note3→e2。

    用户向量分别指向 e0 与 e2，使验证段留出的 note2/note3 能被“模型”精确命中，
    而热度基线只认识训练段的 note1，从而形成可断言的差距。
    """
    root.mkdir(parents=True, exist_ok=True)
    note_vectors = np.stack([_unit(0), _unit(1), _unit(2)])
    user_vectors = np.stack([_unit(0), _unit(2)])
    np.save(root / "note_embeddings.npy", note_vectors)
    np.save(root / "user_embeddings.npy", user_vectors)
    mapping = {
        "user_id_to_idx": {"1": 0, "2": 1},
        "note_id_to_idx": {"1": 0, "2": 1, "3": 2},
        "embedding_dim": DIM,
    }
    (root / "id_mapping.json").write_text(
        json.dumps(mapping, ensure_ascii=False), encoding="utf-8"
    )
    return root


def _write_interactions(path: Path) -> Path:
    """训练段只对 note1 有正反馈，验证段分别留出 note2 / note3。"""
    header = (
        "user_id,note_id,event_type,timestamp,position,dwell_time,"
        "category_id,author_id,device_id\n"
    )
    rows = []
    for index in range(10):
        user = 1 if index % 2 == 0 else 2
        rows.append(f"{user},1,like,{index + 1},0,0,1,9,ci")
    rows.append("1,2,like,100,0,0,1,9,ci")
    rows.append("2,3,like,101,0,0,1,9,ci")
    path.write_text(header + "\n".join(rows) + "\n", encoding="utf-8")
    return path


def _write_rows(path: Path, rows: list[str]) -> Path:
    """按给定行写交互 CSV，便于精确控制验证段留出哪几个正例。"""
    header = (
        "user_id,note_id,event_type,timestamp,position,dwell_time,"
        "category_id,author_id,device_id\n"
    )
    path.write_text(header + "\n".join(rows) + "\n", encoding="utf-8")
    return path


def _train_rows(count: int = 10) -> list[str]:
    """训练段：count 行 note1 正反馈，时间戳 1..count，用户 1/2 交替。"""
    return [
        f"{1 if index % 2 == 0 else 2},1,like,{index + 1},0,0,1,9,ci"
        for index in range(count)
    ]


class TestMetrics:
    """指标数学：命中数、全量召回口径与 NDCG 理想排序。"""

    def test_recall_uses_full_truth_size(self):
        """Recall@K 分母是该用户的全部留出正样本，而不是 min(|truth|, K)。"""
        assert recall_at_k([1, 2], {1, 3}) == pytest.approx(0.5)

    def test_ndcg_prefers_earlier_hits(self):
        """同一命中放在第 1 位应优于第 2 位。"""
        early = ndcg_at_k([5, 6], {5})
        late = ndcg_at_k([6, 5], {5})
        assert early == pytest.approx(1.0)
        assert late < early

    def test_rank_items_skips_seen(self):
        """已见物料必须从候选里剔除，否则会把记忆当召回。"""
        scores = np.array([0.9, 0.8, 0.7], dtype=np.float32)
        assert rank_items(scores, seen={0}, top_k=2) == [1, 2]

    def test_recall_counts_unindexable_positives_as_misses(self):
        """不可召回正例只进分母：命中 1 个、另有 1 个不可召回时 recall=0.5。"""
        assert recall_at_k([1], {1}, unindexable=1) == pytest.approx(0.5)
        assert recall_at_k([9], set(), unindexable=1) == pytest.approx(0.0)

    def test_ndcg_ideal_length_includes_unindexable(self):
        """理想排序长度按 min(总正例数, K) 算，不可召回正例会把 NDCG 压低。"""
        full = ndcg_at_k([1, 2], {1, 2})
        penalized = ndcg_at_k([1, 2], {1, 2}, ideal_len=3)
        assert full == pytest.approx(1.0)
        assert penalized < full


class TestEvaluate:
    """端到端评估：模型应命中验证段留出项，热度基线只推训练段热门。"""

    def test_model_beats_popularity_at_k1(self, tmp_path: Path):
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_interactions(tmp_path / "interactions.csv")

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.2,
            ks=(1, 2),
        )

        assert report["users_evaluated"] == 2
        assert report["items"] == 3
        assert report["rows"] == {"total": 12, "train": 10, "validation": 2}
        # 门禁固定读 NDCG@10 / Recall@20 / Recall@50，因此即使只请求 1/2 也必须补齐。
        assert report["ks"] == [1, 2, 10, 20, 50]
        assert report["model"]["recall@1"] == pytest.approx(1.0)
        assert report["model"]["ndcg@1"] == pytest.approx(1.0)
        # 训练段只有 note1，已见剔除后热度基线只能按索引顺序推 note2。
        assert report["popularity_baseline"]["recall@1"] == pytest.approx(0.5)
        assert report["model"]["recall@1"] > report["popularity_baseline"]["recall@1"]

    def test_no_leakage_from_train_positives(self, tmp_path: Path):
        """验证段若再次出现训练段已见物料，不得计入留出正样本。"""
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_interactions(tmp_path / "interactions.csv")
        with interactions.open("a", encoding="utf-8") as handle:
            handle.write("1,1,like,102,0,0,1,9,ci\n")

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.2,
            ks=(1,),
        )

        # 追加的 note1 属于训练已见，不应抬高 mean_truth_per_user。
        assert report["mean_truth_per_user"] == pytest.approx(1.0)


class TestUnindexablePositives:
    """不在 bundle 词表的留出正例不可召回，只能按 miss 计入分母。"""

    def test_build_eval_sets_records_unindexable_per_user(self, tmp_path: Path):
        """用户不在 bundle 的整套正例不评估；在 bundle 但物品缺失的按用户记账。"""
        interactions = _write_rows(
            tmp_path / "interactions.csv",
            _train_rows()
            + [
                "1,99,like,100,0,0,1,9,ci",
                "3,98,like,101,0,0,1,9,ci",
            ],
        )

        sets = build_eval_sets(
            interactions,
            user_ids=[1, 2],
            note_ids=[1, 2, 3],
            val_ratio=0.2,
        )

        # 只有用户 1 的 note99 属于“在 bundle 的用户 + 不在词表的物品”。
        assert sets["truth_unindexable"] == {1: 1}
        assert sets["unindexable_positive_rows"] == 1
        assert sets["positive_validation_rows"] == 2
        # 用户 1 没有可召回正例但仍有正例，必须留在评估集合里（集合为空）。
        assert sets["eval_truth"] == {1: set()}

    def test_only_positive_unindexable_scores_zero(self, tmp_path: Path):
        """唯一正例不可召回 → recall@K=0，且用户不会被当成“无正例”剔掉。"""
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_rows(
            tmp_path / "interactions.csv",
            _train_rows() + ["2,99,like,100,0,0,1,9,ci"],
        )

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.1,
            ks=(1, 10),
        )

        assert report["users_evaluated"] == 1
        assert report["unindexable_positive_rows"] == 1
        assert report["unindexable_positive_ratio"] == pytest.approx(1.0)
        assert report["mean_unindexable_per_user"] == pytest.approx(1.0)
        assert report["mean_truth_per_user"] == pytest.approx(1.0)
        assert report["model"]["recall@1"] == pytest.approx(0.0)
        assert report["model"]["recall@10"] == pytest.approx(0.0)
        assert report["model"]["ndcg@10"] == pytest.approx(0.0)
        assert report["popularity_baseline"]["recall@10"] == pytest.approx(0.0)

    def test_all_positives_indexable_keeps_metrics(self, tmp_path: Path):
        """全部正例都在 bundle 时新字段为 0，原有指标保持原值。"""
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_interactions(tmp_path / "interactions.csv")

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.2,
            ks=(1, 2),
        )

        assert report["unindexable_positive_rows"] == 0
        assert report["unindexable_positive_ratio"] == 0.0
        assert report["mean_unindexable_per_user"] == 0.0
        assert report["users_evaluated"] == 2
        assert report["mean_truth_per_user"] == pytest.approx(1.0)
        assert report["model"]["recall@1"] == pytest.approx(1.0)
        assert report["model"]["ndcg@1"] == pytest.approx(1.0)
        assert report["popularity_baseline"]["recall@1"] == pytest.approx(0.5)

    def test_partial_unindexable_uses_full_denominator(self, tmp_path: Path):
        """2 个可召回 + 1 个不可召回：recall 与 NDCG 的分母都是 3。"""
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_rows(
            tmp_path / "interactions.csv",
            _train_rows()
            + [
                "1,2,like,100,0,0,1,9,ci",
                "1,3,like,101,0,0,1,9,ci",
                "1,99,like,102,0,0,1,9,ci",
            ],
        )

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.2,
            ks=(1, 2, 10),
        )

        assert report["users_evaluated"] == 1
        assert report["rows"] == {"total": 13, "train": 10, "validation": 3}
        assert report["unindexable_positive_rows"] == 1
        assert report["unindexable_positive_ratio"] == pytest.approx(1 / 3, abs=1e-6)
        assert report["mean_unindexable_per_user"] == pytest.approx(1.0)
        assert report["mean_truth_per_user"] == pytest.approx(3.0)
        # 用户向量指向 note1（已见被剔除），因此 top-2 命中 note2/note3，note99 永远拿不到。
        assert report["model"]["recall@1"] == pytest.approx(1 / 3)
        assert report["model"]["recall@2"] == pytest.approx(2 / 3)
        assert report["model"]["recall@10"] == pytest.approx(2 / 3)
        assert report["popularity_baseline"]["recall@2"] == pytest.approx(2 / 3)
        ideal = 1.0 + 1.0 / np.log2(3.0) + 0.5
        assert report["model"]["ndcg@10"] == pytest.approx(
            (1.0 + 1.0 / np.log2(3.0)) / ideal, abs=1e-6
        )

    def test_user_outside_bundle_not_counted(self, tmp_path: Path):
        """用户不在 bundle 时其正例整体不评估，也不进不可召回统计。"""
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_rows(
            tmp_path / "interactions.csv",
            _train_rows()
            + [
                "1,99,like,100,0,0,1,9,ci",
                "3,98,like,101,0,0,1,9,ci",
            ],
        )

        report = evaluate(
            bundle_dir=bundle,
            interactions_path=interactions,
            val_ratio=0.2,
            ks=(1,),
        )

        # 验证段 2 行正反馈里只有用户 1 的那行算不可召回。
        assert report["users_evaluated"] == 1
        assert report["unindexable_positive_rows"] == 1
        assert report["unindexable_positive_ratio"] == pytest.approx(0.5)
        assert report["mean_unindexable_per_user"] == pytest.approx(1.0)
        assert report["model"]["recall@1"] == pytest.approx(0.0)


class TestGates:
    """门禁语义：主门禁看 NDCG@10，覆盖门禁看 Recall@50，绝对下限独立生效。"""

    def _report(
        self,
        ndcg10: float,
        recall50: float,
        *,
        baseline_ndcg10: float = 0.1,
        baseline_recall50: float = 0.5,
        recall20: float = 0.2,
    ) -> dict:
        return {
            "model": {
                "ndcg@10": ndcg10,
                "recall@20": recall20,
                "recall@50": recall50,
            },
            "popularity_baseline": {
                "ndcg@10": baseline_ndcg10,
                "recall@20": 0.1,
                "recall@50": baseline_recall50,
            },
        }

    def test_passes_when_model_beats_baseline(self):
        failures = check_gates(
            self._report(0.2, 0.9), min_recall_at_k=0.05, require_baseline_win=True
        )
        assert failures == []

    def test_fails_when_ndcg_ties_baseline(self):
        failures = check_gates(
            self._report(0.1, 0.9, baseline_ndcg10=0.1),
            min_recall_at_k=0.0,
            require_baseline_win=True,
        )
        assert len(failures) == 1
        assert "ndcg@10" in failures[0]

    def test_fails_when_coverage_drops_below_baseline(self):
        failures = check_gates(
            self._report(0.3, 0.4, baseline_recall50=0.5),
            min_recall_at_k=0.0,
            require_baseline_win=True,
        )
        assert len(failures) == 1
        assert "recall@50" in failures[0]

    def test_fails_when_below_absolute_floor(self):
        failures = check_gates(
            self._report(0.3, 0.9, recall20=0.01),
            min_recall_at_k=0.05,
            require_baseline_win=True,
        )
        assert len(failures) == 1
        assert "绝对下限" in failures[0]

    def test_baseline_gate_can_be_disabled(self):
        failures = check_gates(
            self._report(
                0.0, 0.0, baseline_ndcg10=0.5, baseline_recall50=0.9
            ),
            min_recall_at_k=0.0,
            require_baseline_win=False,
        )
        assert failures == []


class TestCli:
    """CLI：报告落盘、门禁失败返回非零。"""

    def test_writes_report_and_passes(self, tmp_path: Path):
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_interactions(tmp_path / "interactions.csv")
        output = tmp_path / "out"

        code = main(
            [
                "--bundle",
                str(bundle),
                "--interactions",
                str(interactions),
                "--k",
                "1",
                "2",
                "--no-require-baseline-win",
                "--output-dir",
                str(output),
            ]
        )

        assert code == 0
        report = json.loads((output / "recall_eval.json").read_text(encoding="utf-8"))
        assert report["schema"] == "recall-eval-v1"
        assert report["gates"]["passed"] is True

    def test_returns_non_zero_when_gate_fails(self, tmp_path: Path):
        bundle = _write_bundle(tmp_path / "bundle")
        interactions = _write_interactions(tmp_path / "interactions.csv")

        code = main(
            [
                "--bundle",
                str(bundle),
                "--interactions",
                str(interactions),
                "--k",
                "1",
                "--min-recall-at-20",
                "1.5",
            ]
        )

        assert code == 1
