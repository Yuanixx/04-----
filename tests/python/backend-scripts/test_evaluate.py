"""evaluate.py 离线评估纯函数回归测试。

测试通过同目录 ``conftest.py`` 从 ``backend/scripts`` 导入评估工具，仅使用内存
DataFrame/集合，不连接 PostgreSQL/Redis。覆盖时间切分边界、热门/ItemCF 召回与三类
离线指标的数值正确性，防止评估口径漂移导致模型上线决策失真。
"""

from __future__ import annotations

from collections import defaultdict

import pandas as pd
import pytest

from evaluate import (
    cf_baseline,
    hit_rate_at_k,
    hot_baseline,
    main,
    ndcg_at_k,
    recall_at_k,
    time_split,
)


def test_time_split_keeps_short_users_in_train_and_splits_ratio():
    """测试点：时间切分对不足五条交互的用户应全留训练集，其余按比例切尾部。

    预置：3 条交互（u1）、10 条交互（u2）、单条交互（u3）的用户与空 DataFrame；
    步骤：test_ratio=0.2 调用 time_split 并检查各用户训练/测试归属，另测空输入；
    预期：u1/u3 全在训练、u2 按 8/2 切分且测试取时间最末两条、空输入返回两个
    空字典。防止训练数据漏进测试或未来行为泄漏进离线评估。
    """
    df = pd.DataFrame(
        {
            "user_id": [1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3],
            "note_id": list(range(14)),
            "created_at": list(range(14)),
        }
    )
    train, test = time_split(df, test_ratio=0.2)
    assert set(train[1]) == {0, 1, 2}
    assert 1 not in test
    assert len(train[2]) == 8
    assert len(test[2]) == 2
    assert 13 in train[3]
    assert 3 not in test

    empty_train, empty_test = time_split(pd.DataFrame(columns=["user_id", "note_id"]))
    assert empty_train == {}
    assert empty_test == {}


def test_hot_baseline_ranks_by_train_coverage():
    """测试点：热门 baseline 应按训练集用户覆盖数降序输出全局 Top-K。

    预置：三个用户交互集合使覆盖数 30>20>10；步骤：k=2 取榜并另测空训练集；
    预期：所有用户拿到相同的 [30, 20]（并列项稳定截断），空训练集返回空字典。
    防止热门榜混入训练集外未验证物料而高估在线热榜效果。
    """
    train = {1: {10, 20, 30}, 2: {20, 30}, 3: {30}}
    top2 = hot_baseline(train, k=2)
    assert top2[1] == [30, 20]
    assert top2[2] == [30, 20]
    assert top2[3] == [30, 20]
    assert hot_baseline({}, k=10) == {}


def test_cf_baseline_never_recommends_trained_items():
    """测试点：ItemCF 召回应过滤用户已交互物品，且候选按共现频率排序。

    预置：u1 交互 {1,2}、u2 交互 {1,3} 的最小共现图；步骤：k=10 调用并逐用户
    断言；预期：已交互物品绝不出现在各自推荐里、u1 能看到经 u2 共现传导的
    物品 3、无候选用户与空训练集返回空列表/字典。防止训练物品被重复召回而
    虚高 HitRate。
    """
    train = {1: {1, 2}, 2: {1, 3}}
    recs = cf_baseline(train, k=10)
    assert 1 not in recs[1]
    assert 2 not in recs[1]
    assert 3 in recs[1]
    assert 1 not in recs[2]
    assert 3 not in recs[2]
    assert recs[2] == [2]
    assert cf_baseline({}, k=10) == {}


def test_ndcg_at_k_scores_position_and_truncates_at_k():
    """测试点：NDCG@K 应对命中位置敏感、空真值归零并严格截断到 K。

    预置：完全命中/部分命中/乱序/空真值/K=0/K=1 等八种组合；步骤：逐一调用
    并比较数值与相对大小；预期：全命中得 1.0、真值为子集时仍可满分、乱序
    严格小于正序、空真值与空列表返回 0.0、K 截断外的命中不计增益。防止分母
    为零除错与截断语义漂移。
    """
    assert ndcg_at_k([1, 2, 3], {1, 2, 3}, k=3) == 1.0
    assert ndcg_at_k([1, 2, 3], {1, 2}, k=3) == 1.0
    assert ndcg_at_k([3, 2, 1], {1, 2}, k=3) < 1.0
    assert ndcg_at_k([1, 2, 3], {1, 2}, k=3) > ndcg_at_k([3, 2, 1], {1, 2}, k=3)
    assert ndcg_at_k([1, 2, 3], set(), k=3) == 0.0
    assert ndcg_at_k([1, 2, 3], {1}, k=1) == 1.0
    assert ndcg_at_k([3, 1], {1}, k=2) < 1.0
    assert ndcg_at_k([], {1}, k=3) == 0.0


def test_hit_rate_at_k_returns_boolean_hit_within_k():
    """测试点：HitRate@K 应只判定 K 内是否存在命中，与命中个数无关。

    预置：K 内命中、未命中、命中被截断、空列表四种输入；步骤：逐一调用比对
    0/1 值；预期：截断外命中不计为命中，空列表返回 0.0。防止高估召回质量。
    """
    assert hit_rate_at_k([1, 2, 3], {3}, k=3) == 1.0
    assert hit_rate_at_k([1, 2, 3], {9}, k=3) == 0.0
    assert hit_rate_at_k([1, 2, 3], {3}, k=2) == 0.0
    assert hit_rate_at_k([], {1}, k=3) == 0.0


def test_recall_at_k_reports_hit_proportion_of_truth():
    """测试点：Recall@K 应返回"K 内命中数 / 真值总数"，空真值归零。

    预置：完全召回、部分召回（1/3）、命中被 K 截断与空列表四种输入；步骤：
    逐一调用并比对精确值；预期：比例计算正确且空真值返回 0.0 而非除零错误。
    防止召回率被截断外命中虚高。
    """
    assert recall_at_k([1, 2, 3], {1, 2, 3}, k=3) == 1.0
    assert recall_at_k([1, 2, 3], {1, 4, 5}, k=3) == 1 / 3
    assert recall_at_k([1, 2, 3], {3}, k=2) == 0.0
    assert recall_at_k([], {1}, k=3) == 0.0


def _legacy_cf_baseline(train: dict[int, set[int]], k: int = 10):
    """旧实现快照：为每个用户遍历全量共现对，作为行为等价性的参照。"""
    co_occur: dict[tuple[int, int], int] = defaultdict(int)
    for uid, nids in train.items():
        nids_list = list(nids)
        for i in range(len(nids_list)):
            for j in range(i + 1, len(nids_list)):
                co_occur[(nids_list[i], nids_list[j])] += 1
                co_occur[(nids_list[j], nids_list[i])] += 1

    recommendations: dict[int, list[int]] = {}
    for uid in train:
        scores: dict[int, int] = defaultdict(int)
        for nid in train[uid]:
            for (a, b), cnt in co_occur.items():
                if a == nid and b not in train[uid]:
                    scores[b] += cnt
        top_k = sorted(scores.keys(), key=lambda n: scores[n], reverse=True)[:k]
        recommendations[uid] = top_k
    return recommendations


def test_cf_baseline_optimized_matches_legacy_results():
    """测试点：优化版 ItemCF 应与旧 O(n²) 实现逐用户返回完全相同的 Top-K。

    预置：六用户重叠交互、含共现并列与空候选用户的训练图；步骤：k=5 与 k=3
    两档分别对比新旧实现输出；预期：字典逐用户逐元素相等（含并列顺序）。
    防止索引优化改变计分聚合顺序，导致离线指标在实现间漂移。
    """
    train = {
        1: {1, 2, 3, 4},
        2: {2, 3, 5},
        3: {3, 4, 5, 6, 7},
        4: {10, 11},
        5: {1, 2, 7, 8, 9},
        6: {2, 4, 6, 8, 10},
    }
    assert cf_baseline(train, k=5) == _legacy_cf_baseline(train, k=5)
    assert cf_baseline(train, k=3) == _legacy_cf_baseline(train, k=3)


def test_cf_baseline_optimized_matches_legacy_on_tic_ties():
    """测试点：共现分值并列时候选顺序应与旧实现完全一致。

    预置：五用户两两交互、刻意制造大量并列分的训练图；步骤：k=10 对比新旧
    实现完整列表；预期：相等。防止 Python sorted 稳定性差异悄悄改变召回顺序。
    """
    train = {1: {1, 2}, 2: {1, 3}, 3: {2, 3}, 4: {2, 4}, 5: {3, 4}}
    assert cf_baseline(train, k=10) == _legacy_cf_baseline(train, k=10)


def test_main_rejects_out_of_range_test_ratio():
    """测试点：CLI ``--test-ratio`` 越界时应以退出码 2 拒绝执行。

    预置：1.5 / 0 / -0.1 / 1.0 四个越界值（开区间 (0,1) 两端均非法）；步骤：
    逐一以 argv 调用 main 并捕获 SystemExit；预期：四次退出码均为 2。防止
    非法比例静默生成退化切分污染评估结论。
    """
    with pytest.raises(SystemExit) as excinfo:
        main(["--test-ratio", "1.5"])
    assert excinfo.value.code == 2
    with pytest.raises(SystemExit) as excinfo:
        main(["--test-ratio", "0"])
    assert excinfo.value.code == 2
    with pytest.raises(SystemExit) as excinfo:
        main(["--test-ratio", "-0.1"])
    assert excinfo.value.code == 2
    with pytest.raises(SystemExit) as excinfo:
        main(["--test-ratio", "1.0"])
    assert excinfo.value.code == 2
