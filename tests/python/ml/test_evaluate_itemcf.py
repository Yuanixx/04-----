"""ItemCF 召回评估的口径测试：同簇扩散、时间衰减、已见剔除、分母与冷用户。

用小矩阵精确控制共现结构，断言的是评估口径本身，而不是真实数据上的效果
——后者由 ``ml/verification/qilin-itemcf-recall-2026-12-05.json`` 给出。
"""

from __future__ import annotations

from pathlib import Path

from scripts.evaluate_itemcf import evaluate_itemcf

HEADER = (
    "user_id,note_id,event_type,timestamp,position,dwell_time,"
    "category_id,author_id,device_id\n"
)


def _write_interactions(
    path: Path,
    train: list[tuple[int, int, str, int]],
    val: list[tuple[int, int, str, int]],
) -> Path:
    """按控制好的行写交互 CSV，并核对验证段行数确实等于 ``time_based_split`` 的切法。

    ``time_based_split`` 取 ``round(n × 0.2)`` 条最新行为验证段；fixture 里的
    ``val`` 行必须正好是这个数量，否则断言会落在意料之外的用户上。
    """
    rows = train + val
    expected = max(1, min(len(rows) - 1, int(round(len(rows) * 0.2))))
    assert len(val) == expected, f"验证段应为 {expected} 行，实际 {len(val)} 行"
    lines = [
        f"{user},{note},{event},{timestamp},0,0,1,9,ci"
        for user, note, event, timestamp in rows
    ]
    path.write_text(HEADER + "\n".join(lines) + "\n", encoding="utf-8")
    return path


def _cluster_fixture(path: Path) -> Path:
    """两簇共现：{10,11} 与 {20,21}；用户 3 训练段只有 10，验证段留出 11。"""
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
    ]
    val = [(3, 11, "like", 9000), (6, 901, "like", 9001)]
    return _write_interactions(path, train, val)


class TestClusterDiffusion:
    """同簇物品应该被种子物品扩散到头部。"""

    def test_same_cluster_item_ranked_first(self, tmp_path):
        """用户 3 只爱过 10，验证段留出同簇的 11：ItemCF 必须把它排到第 1。"""
        report = evaluate_itemcf(interactions_path=_cluster_fixture(tmp_path / "i.csv"))
        assert report["users_evaluated"] == 1
        assert report["cold_users"] == 0
        assert report["itemcf"]["recall@10"] == 1.0
        # 单条正例、ideal_len=1：ndcg 为 1 等价于第 1 位命中。
        assert report["itemcf"]["ndcg@10"] == 1.0


class TestTimeDecay:
    """近期共现的权重高于久远共现。"""

    def test_recent_cooccur_outranks_distant(self, tmp_path):
        """10-11 相邻 60 秒、10-12 相邻 3 天；两条邻居里必须 11 排第一。"""
        train = [
            (1, 10, "like", 1000),
            (1, 11, "like", 1060),
            (2, 10, "like", 1000),
            (2, 12, "like", 260200),
            (4, 20, "like", 1100),
            (5, 21, "like", 1200),
            (6, 22, "like", 1300),
            (3, 10, "like", 2000),
        ]
        # 12 只是同一用户的邻居（干扰项），不进 truth；第 1 位必须是 11。
        val = [(3, 11, "like", 900000), (7, 901, "like", 900001)]
        path = _write_interactions(tmp_path / "i.csv", train, val)
        report = evaluate_itemcf(interactions_path=path, ks=(1,))
        assert report["itemcf"]["recall@1"] == 1.0
        assert report["itemcf"]["ndcg@1"] == 1.0


class TestSeenItems:
    """训练段已见物品不得出现在推荐里，否则是「记忆当召回」。"""

    def test_train_seen_items_excluded(self, tmp_path):
        """用户 3 训练段爱过 10、11，验证段留出 12；第 1 位必须是 12 而不是 11。"""
        train = [
            (1, 10, "like", 1000),
            (1, 11, "like", 1010),
            (1, 12, "like", 300000),
            (2, 10, "like", 1000),
            (2, 11, "like", 1010),
            (2, 12, "like", 300000),
            (3, 10, "like", 1500),
            (3, 11, "like", 1520),
        ]
        val = [(3, 12, "like", 900000), (7, 901, "like", 900001)]
        path = _write_interactions(tmp_path / "i.csv", train, val)
        report = evaluate_itemcf(interactions_path=path, ks=(1,))
        assert report["itemcf"]["recall@1"] == 1.0


class TestUnindexablePositives:
    """不在候选集合里的留出正例按 miss 计入分母，不能被静默丢弃。"""

    def test_unindexable_positive_counts_as_miss(self, tmp_path):
        """用户 3 留出 11（可召回）与 999（训练段从未出现）：recall = 1/2。"""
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
        ]
        val = [(3, 11, "like", 9000), (3, 999, "like", 9001)]
        path = _write_interactions(tmp_path / "i.csv", train, val)
        report = evaluate_itemcf(interactions_path=path)
        assert report["protocol"]["unindexable_positive_rows"] == 1
        assert report["unindexable_positive_ratio"] == 0.5
        assert report["itemcf"]["recall@10"] == 0.5
        # ideal_len = min(1 + 1, 10) = 2 → 1 / (1 + 1/log2(3))
        assert report["itemcf"]["ndcg@10"] == 0.613147
        assert report["protocol"]["recall_ceiling"] == 0.5


class TestPopularityBaseline:
    """热度基线与 ItemCF 共用用户集合和分母。"""

    def test_popularity_shares_denominator(self, tmp_path):
        """热度命中 1 条、分母含 1 条不可召回正例：recall@1 = 0.5 而非 1.0。"""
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
        ]
        val = [(3, 11, "like", 9000), (3, 999, "like", 9001)]
        path = _write_interactions(tmp_path / "i.csv", train, val)
        report = evaluate_itemcf(interactions_path=path, ks=(1,))
        assert report["popularity"]["recall@1"] == 0.5
        assert report["itemcf"]["recall@1"] == 0.5
        assert set(report["popularity"]) == set(report["itemcf"])


class TestColdUsers:
    """没有种子的冷用户跳过并计数，不污染均值。"""

    def test_cold_user_skipped_and_counted(self, tmp_path):
        """用户 7 训练段只有曝光（view），没有可扩散种子，验证段正例仍排在评估外。"""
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
            (7, 40, "view", 165),
        ]
        val = [(3, 11, "like", 9000), (7, 40, "like", 9001)]
        path = _write_interactions(tmp_path / "i.csv", train, val)
        report = evaluate_itemcf(interactions_path=path)
        assert report["cold_users"] == 1
        assert report["users_evaluated"] == 1


class TestDeterminism:
    """同一输入两次运行必须逐字段一致，便于作为回归基线比对。"""

    def test_report_is_deterministic(self, tmp_path):
        path = _cluster_fixture(tmp_path / "i.csv")
        first = evaluate_itemcf(interactions_path=path)
        second = evaluate_itemcf(interactions_path=path)
        assert first == second
