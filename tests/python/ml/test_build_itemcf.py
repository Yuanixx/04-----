"""ItemCF 离线相似度作业的契约与确定性测试。"""

from __future__ import annotations

from scripts.build_itemcf import build_similarity


def _records(spec):
    """把 (user, note, ts, event) 元组列表展开为作业输入，事件类型由调用方保证。"""
    return [
        {"user_id": user, "note_id": note, "timestamp": ts} for user, note, ts in spec
    ]


class TestSimilarityTable:
    """相似表的结构、排序与对称性。"""

    def test_neighbors_sorted_and_capped(self):
        """邻居按相似度降序，且数量不超过 top_k。"""
        spec = [
            ("u1", "a", 0),
            ("u1", "b", 10),
            ("u1", "c", 20),
            ("u2", "a", 0),
            ("u2", "b", 10),
            ("u2", "c", 30),
        ]
        result = build_similarity(_records(spec), top_k=1)
        assert result["params"]["top_k"] == 1
        for pairs in result["similarities"].values():
            assert len(pairs) == 1
        scores = [pair[1] for pair in result["similarities"]["a"]]
        assert scores == sorted(scores, reverse=True)

    def test_similarity_is_symmetric(self):
        """同一共现对在两侧的分数必须一致。"""
        spec = [
            ("u1", "a", 0),
            ("u1", "b", 5),
            ("u2", "a", 0),
            ("u2", "b", 5),
        ]
        result = build_similarity(_records(spec))
        left = dict((pair[0], pair[1]) for pair in result["similarities"]["a"])
        right = dict((pair[0], pair[1]) for pair in result["similarities"]["b"])
        assert left["b"] == right["a"]

    def test_repeated_interaction_counted_once(self):
        """同一用户对同一物品的重复正反馈不重复计数，避免自相关放大。"""
        single = build_similarity(
            _records([("u1", "a", 0), ("u1", "b", 10), ("u2", "a", 0), ("u2", "b", 10)])
        )
        repeated = build_similarity(
            _records(
                [
                    ("u1", "a", 0),
                    ("u1", "b", 10),
                    ("u1", "a", 20),
                    ("u2", "a", 0),
                    ("u2", "b", 10),
                ]
            )
        )
        assert single["stats"]["items"] == repeated["stats"]["items"]
        assert single["similarities"]["a"][0][1] == repeated["similarities"]["a"][0][1]

    def test_deterministic_output(self):
        """同输入两次计算的统计与相似表逐字段一致。"""
        spec = [
            ("u1", "a", 0),
            ("u1", "b", 10),
            ("u1", "c", 40),
            ("u2", "b", 0),
            ("u2", "c", 15),
        ]
        first = build_similarity(_records(spec))
        second = build_similarity(_records(spec))
        assert first == second

    def test_time_decay_prefers_close_pairs(self):
        """时间差更小的物品对权重更高。"""
        close = build_similarity(
            _records([("u1", "a", 0), ("u1", "b", 60), ("u2", "a", 0), ("u2", "b", 60)])
        )
        far = build_similarity(
            _records(
                [("u1", "a", 0), ("u1", "b", 86400), ("u2", "a", 0), ("u2", "b", 86400)]
            )
        )
        assert close["similarities"]["a"][0][1] > far["similarities"]["a"][0][1]

    def test_quality_gate_reports_coverage(self):
        """覆盖率与门禁字段由实际邻居数决定。"""
        result = build_similarity(
            _records([("u1", "a", 0), ("u1", "b", 10), ("u2", "a", 0), ("u2", "b", 10)])
        )
        assert result["quality"]["item_coverage"] == 1.0
        assert result["quality"]["passes_gate"] is True
