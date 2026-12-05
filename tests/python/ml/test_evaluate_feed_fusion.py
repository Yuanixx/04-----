"""Feed 多路融合评估的口径测试：RRF 排序、加权主导权、并集去重、已见剔除、分母与确定性。

用小矩阵精确控制三路候选，断言的是融合与评估口径本身，而不是真实数据上的效果
——后者由 ``ml/verification/qilin-feed-fusion-2026-12-05.json`` 给出。
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from scripts.evaluate_feed_fusion import (
    evaluate_feed_fusion,
    fuse_rrf,
    fuse_union_hot_order,
    fuse_weighted,
    hot_top_k,
    normalize_scores,
    vector_top_k,
)
from scripts.evaluate_recall import ndcg_at_k

HEADER = (
    "user_id,note_id,event_type,timestamp,position,dwell_time,"
    "category_id,author_id,device_id\n"
)


def _write_interactions(path: Path) -> Path:
    """20 行交互：16 行训练 + 4 行验证（``time_based_split`` 的 20% 正好是 4 行）。

    结构：
    - 物品 10/11 共现于用户 1、2，物品 20/21 共现于用户 4、5、6；
    - 用户 3 训练段只有 10，验证段留出 11（可召回）与 999（不在任何词表 → 不可召回）；
    - 用户 6 训练段见过 20/21，验证段留出 12（可召回）；
    - 用户 4 验证段只有 31（不在任何词表 → 不可召回，truth 为空）。
    """
    train = [
        (1, 10, "like", 100),
        (1, 11, "like", 130),
        (2, 10, "like", 110),
        (2, 11, "like", 140),
        (4, 20, "like", 120),
        (4, 21, "like", 150),
        (5, 20, "like", 125),
        (5, 21, "like", 155),
        (3, 10, "like", 160),
        (6, 20, "like", 165),
        (6, 21, "like", 170),
        (7, 30, "like", 175),
        (7, 12, "like", 176),
        (8, 10, "like", 180),
        (1, 30, "like", 185),
        (2, 12, "like", 190),
    ]
    val = [
        (3, 11, "like", 9000),
        (3, 999, "like", 9001),
        (6, 12, "like", 9002),
        (4, 31, "like", 9003),
    ]
    rows = train + val
    lines = [
        f"{user},{note},{event},{timestamp},0,0,1,9,ci"
        for user, note, event, timestamp in rows
    ]
    path.write_text(HEADER + "\n".join(lines) + "\n", encoding="utf-8")
    return path


def _write_bundle(directory: Path) -> Path:
    """写一个最小双塔 bundle：用户 1..8、物品 10/11/12/20/21/30，三维单位向量。

    向量刻意造成「用户 3 最像物品 10（已见）→ 其次 11」的排序，用来验证已见剔除
    发生在双塔通道内部，而不是只在融合后才补刀。
    """
    directory.mkdir(parents=True, exist_ok=True)
    note_ids = [10, 11, 12, 20, 21, 30]
    user_ids = [1, 2, 3, 4, 5, 6, 7, 8]
    note_vectors = np.asarray(
        [
            [1.0, 0.0, 0.0],  # 10：用户 3 最像，训练段已见
            [0.9, 0.1, 0.0],  # 11：次相似
            [0.0, 1.0, 0.0],  # 12
            [0.0, 0.0, 1.0],  # 20
            [0.0, 0.0, 1.0],  # 21
            [-1.0, 0.0, 0.0],  # 30：与用户 3 完全反向
        ],
        dtype=np.float32,
    )
    user_vectors = np.asarray(
        [
            [1.0, 0.0, 0.0],  # 1
            [1.0, 0.0, 0.0],  # 2
            [1.0, 0.0, 0.0],  # 3
            [0.0, 0.0, 1.0],  # 4
            [0.0, 0.0, 1.0],  # 5
            [0.0, 0.0, 1.0],  # 6
            [0.0, 1.0, 0.0],  # 7
            [1.0, 0.0, 0.0],  # 8
        ],
        dtype=np.float32,
    )
    (directory / "id_mapping.json").write_text(
        json.dumps(
            {
                "embedding_dim": 3,
                "user_id_to_idx": {str(user): row for row, user in enumerate(user_ids)},
                "note_id_to_idx": {str(note): row for row, note in enumerate(note_ids)},
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    np.save(directory / "user_embeddings.npy", user_vectors)
    np.save(directory / "note_embeddings.npy", note_vectors)
    return directory


class TestRrfFusion:
    """RRF 只看名次：两条各出现一次的记录分数相同，靠物品下标决出先后。"""

    def test_rrf_rank_order_and_tie_break(self):
        channels = {
            "hot": {100: 5.0, 101: 4.0, 102: 3.0},
            "vector": {102: 0.99, 101: 0.5, 103: 0.1},
            "itemcf": {103: 2.0, 100: 1.0},
        }
        # 100：1/61 + 1/62；101 与 102、103 的分数差来自名次，与通道分数无关。
        assert fuse_rrf(channels, rrf_k=60) == [100, 102, 103, 101]

    def test_rrf_excludes_zero_weight_nothing(self):
        """RRF 不读权重：只给 hot 一个通道时应退化成 hot 自身的顺序。"""
        channels = {"hot": {7: 9.0, 3: 1.0}}
        assert fuse_rrf(channels, rrf_k=60) == [7, 3]


class TestWeightedFusion:
    """归一化加权里「谁主导」由权重决定，而不是由分数原量级决定。"""

    def _channels(self) -> dict[str, dict[int, float]]:
        return {
            "hot": {100: 5.0, 101: 4.0, 102: 3.0},
            "vector": {200: 1.0, 201: 0.95, 202: 0.9},
        }

    def test_hot_dominates_with_small_vector_weight(self):
        """vector 权重 0.1：热度三项稳居前三，双塔候选整体压在后面。"""
        ranking = fuse_weighted(
            self._channels(), {"hot": 1.0, "vector": 0.1, "itemcf": 0.0}
        )
        assert ranking == [100, 101, 102, 200, 201, 202]

    def test_vector_dominates_at_equal_weight(self):
        """vector 权重 1.0：归一化后 0.95/0.90 压过热度第二、三名，头部改由双塔占据。"""
        ranking = fuse_weighted(
            self._channels(), {"hot": 1.0, "vector": 1.0, "itemcf": 0.0}
        )
        assert ranking == [100, 200, 201, 202, 101, 102]

    def test_normalize_keeps_sign_when_peak_negative(self):
        """双塔余弦整段为负时不能除以负数，否则排序整体翻转。"""
        assert normalize_scores({1: -0.2, 2: -0.5}) == {1: -0.2, 2: -0.5}


class TestUnionControl:
    """并集去重后仍按热度排序：池子变大，但顺序不变。"""

    def test_union_dedups_and_keeps_hot_order(self):
        channels = {
            "hot": {100: 5.0, 101: 4.0},
            "vector": {101: 0.9, 102: 0.8},
            "itemcf": {100: 2.0, 103: 1.0},
        }
        # 7 个候选去重成 4 个；热度取不到的 102/103 按物品下标升序排在尾部。
        assert fuse_union_hot_order(channels) == [100, 101, 102, 103]


class TestSeenItems:
    """训练段已见物品不得出现在任何一路候选里。"""

    def test_seen_items_removed_from_every_channel(self, tmp_path):
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        report = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        # 用户 3 见过 10（6 个物品里最热的一个）：三种候选都只剩 5 个。
        # 用户 4/6 见过 20、21：热度候选只剩 4 个。
        assert report["candidates"]["mean_pool_size"]["hot"] == pytest.approx(
            13 / 3, abs=1e-4
        )
        assert report["protocol"]["users_evaluated"] == 3

    def test_hot_helper_skips_seen(self):
        counts = np.asarray([9.0, 5.0, 1.0], dtype=np.float64)
        picked = hot_top_k(counts, [0, 1, 2], seen={0}, top_k=2)
        assert list(picked) == [1, 2]


class TestVectorSeenMask:
    """双塔通道的已见剔除发生在打分列上，而不是事后过滤。"""

    def test_excluded_column_cannot_be_selected(self):
        scores = np.asarray([0.99, 0.98, 0.5], dtype=np.float32)
        columns = np.asarray([10, 11, 12], dtype=np.int64)
        picked = vector_top_k(
            scores, columns=columns, excluded_columns=[0], top_k=2
        )
        assert list(picked) == [11, 12]


class TestUnindexablePositives:
    """三个通道都取不到的留出正例按 miss 计入分母。"""

    def test_unindexable_positive_counts_in_denominator(self, tmp_path):
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        report = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        # 验证段 4 条正例里 999 与 31 从未出现在训练段，任何通道都取不到。
        assert report["protocol"]["unindexable_positive_rows"] == 2
        assert report["protocol"]["unindexable_positive_ratio"] == 0.5
        assert report["protocol"]["recall_ceiling"] == 0.5
        assert report["protocol"]["users_evaluated"] == 3
        # 用户 3 命中 1 条（共 2 条真值）/ 用户 6 命中 1 条（共 1 条）/ 用户 4 全 miss。
        assert report["fusion"]["hot_only"]["metrics"]["recall@50"] == pytest.approx(
            0.5, abs=1e-6
        )

    def test_hot_only_ndcg_uses_inflated_ideal_length(self, tmp_path):
        """用户 3 的正例排在第 3 位、理想长度按 2 算：ndcg = 1/log2(4) / (1 + 1/log2(3))。"""
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        report = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        user3 = ndcg_at_k([3, 4, 1, 2, 5], {1}, ideal_len=2)
        user6 = ndcg_at_k([0, 1, 2, 5], {2}, ideal_len=1)
        expected = (user3 + user6 + 0.0) / 3.0
        assert report["fusion"]["hot_only"]["metrics"]["ndcg@10"] == pytest.approx(
            expected, abs=1e-6
        )


class TestFusionReport:
    """报告结构与对照组口径：纯热度必须是并集池排序的下界参照。"""

    def test_report_contains_control_and_weight_grid(self, tmp_path):
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        report = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        kinds = {block["kind"] for block in report["fusion"].values()}
        assert kinds == {"reference", "control", "rrf", "weighted"}
        # 纯热度是所有差值基准，自身差值必须为 0。
        assert set(report["fusion"]["hot_only"]["delta_vs_hot"].values()) == {0.0}
        # 覆盖率上限：池子命中 2 条可召回正例 / 分母 4 条。
        assert report["candidates"]["coverage_of_positive_denominator"]["union"] == 0.5
        assert report["candidates"]["mean_pool_size"]["union"] == pytest.approx(
            13 / 3, abs=1e-4
        )
        assert report["findings"][-1].startswith("结论：")


class TestDeterminism:
    """同一输入两次运行必须逐字段一致，便于作为回归基线比对。"""

    def test_report_is_deterministic(self, tmp_path):
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        first = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        second = evaluate_feed_fusion(bundle_dir=bundle, interactions_path=path)
        assert first == second


class TestWeightScan:
    """权重全 0 等价于纯热度：并集里不该有任何非热度候选被排进来。"""

    def test_zero_weights_reproduce_hot_only(self, tmp_path):
        bundle = _write_bundle(tmp_path / "bundle")
        path = _write_interactions(tmp_path / "i.csv")
        report = evaluate_feed_fusion(
            bundle_dir=bundle,
            interactions_path=path,
            weight_grid=(0.0,),
        )
        zero = report["fusion"]["weighted(hot=1.0,vector=0.0,itemcf=0.0)"]["metrics"]
        assert zero == report["fusion"]["hot_only"]["metrics"]
