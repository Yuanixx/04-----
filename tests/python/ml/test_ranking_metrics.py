"""列表级排序指标（NDCG@K / Recall@K / 覆盖率）的口径测试。

被测对象：``ml/scripts/ranking_metrics.py``。这些指标会直接决定训练产物能不能
通过离线门禁，因此用可以手算的小例子锁定：完美排序为 1、倒序明显更低、K 截断
生效、全负请求不参与均值但计入 skipped。
"""

import pandas as pd
import pytest

from scripts.ranking_metrics import ndcg_at_k, recall_at_k, slate_metrics


def test_ndcg_rewards_perfect_ranking_and_penalizes_worst():
    """测试点：正例置顶 NDCG 为 1，掉出 Top-K 时为 0，掉到第 4 位按 log2 折扣。

    预置：一个请求 1 个正例 + 3 个负例；步骤：理想顺序、正例排第 4；
    预期：ndcg@3 分别为 1.0 与 0.0，ndcg@4 为 1/log2(5)。防止折扣实现写成
    线性、忘记归一化，或把 Top-K 之外的正例仍算作命中。
    """
    labels = [1, 0, 0, 0]
    assert ndcg_at_k(labels, [4, 3, 2, 1], k=3) == pytest.approx(1.0)
    assert ndcg_at_k(labels, [1, 2, 3, 4], k=3) == pytest.approx(0.0)
    assert ndcg_at_k(labels, [1, 2, 3, 4], k=4) == pytest.approx(1 / 2.321928, abs=1e-5)


def test_recall_counts_positive_coverage_in_top_k():
    """测试点：Recall@K 分母是该请求的正例总数，不是 K。

    预置：两个正例分别排第 1、第 3；步骤：recall@1 与 recall@3；预期：
    0.5 与 1.0。防止把分母写成 K 导致指标被稀释。
    """
    labels = [1, 0, 1, 0]
    scores = [4, 3, 2, 1]
    assert recall_at_k(labels, scores, k=1) == pytest.approx(0.5)
    assert recall_at_k(labels, scores, k=3) == pytest.approx(1.0)


def test_slate_metrics_group_by_request_and_skip_all_negative_slates():
    """测试点：按 (user_id, timestamp) 分组，全负请求计入 skipped 但不拉低均值。

    预置：用户 1 的两个请求（一个有正例并排在首位、一个全负），用户 2 一个
    正例请求；步骤：slate_metrics(k=2)；预期：groups=3、scored_groups=2、
    skipped_groups=1、ndcg@2=1.0、recall@2=1.0、覆盖率按 Top-2 推荐计算。
    防止把全负请求当成 0 分样本，凭空压低线上可用模型的分值。
    """
    rows = [
        # 请求 1：正例 101 排第一（分数最高）
        {"user_id": "u1", "timestamp": 100, "note_id": "101", "score": 0.9, "label_ctr": 1},
        {"user_id": "u1", "timestamp": 100, "note_id": "102", "score": 0.1, "label_ctr": 0},
        # 请求 2：全负
        {"user_id": "u1", "timestamp": 200, "note_id": "101", "score": 0.8, "label_ctr": 0},
        {"user_id": "u1", "timestamp": 200, "note_id": "103", "score": 0.2, "label_ctr": 0},
        # 请求 3：正例 103 排第一
        {"user_id": "u2", "timestamp": 100, "note_id": "104", "score": 0.7, "label_ctr": 0},
        {"user_id": "u2", "timestamp": 100, "note_id": "103", "score": 0.8, "label_ctr": 1},
    ]
    metrics = slate_metrics(
        pd.DataFrame(rows), score_column="score", k_values=(2,)
    )

    assert metrics["groups"] == 3
    assert metrics["scored_groups"] == 2
    assert metrics["skipped_groups"] == 1
    assert metrics["ndcg@2"] == pytest.approx(1.0)
    assert metrics["recall@2"] == pytest.approx(1.0)
    # Top-2 推荐集合是 {101,102,104,103}，物品总数 4，覆盖率 1.0。
    assert metrics["coverage@2"] == pytest.approx(1.0)


def test_slate_metrics_reflects_ranking_order():
    """测试点：同一批正例被排到后面时指标必须下降。

    预置：请求含 2 个正例、共 4 个候选；步骤：正例置顶 vs 正例置底；
    预期：置顶 ndcg@4 高于置底，置底 recall@2 为 0。防止实现只算「有没有
    命中」而忽略顺序。
    """
    def rows(scores: list[float]) -> pd.DataFrame:
        return pd.DataFrame(
            {
                "user_id": ["u1"] * 4,
                "timestamp": [100] * 4,
                "note_id": ["1", "2", "3", "4"],
                "score": scores,
                "label_ctr": [1, 1, 0, 0],
            }
        )

    best = slate_metrics(rows([0.9, 0.8, 0.2, 0.1]), score_column="score", k_values=(4,))
    worst = slate_metrics(rows([0.1, 0.2, 0.9, 0.8]), score_column="score", k_values=(2, 4))

    assert best["ndcg@4"] == pytest.approx(1.0)
    assert worst["ndcg@2"] == pytest.approx(0.0)
    assert worst["recall@2"] == pytest.approx(0.0)
    assert worst["ndcg@4"] < best["ndcg@4"]


def test_slate_metrics_rejects_missing_columns():
    """测试点：缺标签/分数列时抛错而不是返回 0 指标。

    预置：只有分组列与分数列；步骤：slate_metrics；预期：ValueError 提到缺列。
    防止训练脚本把「指标算不出来」误报成「指标为 0」。
    """
    with pytest.raises(ValueError):
        slate_metrics(
            pd.DataFrame({"user_id": ["u1"], "timestamp": [1], "score": [0.5]}),
            score_column="score",
        )
