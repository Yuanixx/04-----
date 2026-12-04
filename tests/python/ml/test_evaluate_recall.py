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
