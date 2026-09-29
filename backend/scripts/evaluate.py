"""基于点赞时间切分的离线推荐基线评估脚本。

使用 ``user_like`` 作真值，按时间留后切分，用热门 baseline、ItemCF 和 Redis 热榜计算
NDCG@K、HitRate@K、Recall@K。脚本从 ``backend/scripts`` 运行，只读 PostgreSQL 与
Redis 并打印结果。少于五次交互的用户不进入测试集；集合去重使指标针对物品命中。同一
快照下切分可重复，但并列项顺序可能受集合迭代影响。
"""

from __future__ import annotations

import argparse
import math
from collections import defaultdict

import pandas as pd
from tqdm import tqdm

from import_common import DEFAULT_PG_DSN, get_pg_conn, get_redis_conn

DEFAULT_K = 10
DEFAULT_TEST_RATIO = 0.2


def load_interactions(dsn: str = DEFAULT_PG_DSN) -> pd.DataFrame:
    """按时间读取 ``user_like`` 三列；返回 DataFrame，仅查询且异常原样传播。"""
    with get_pg_conn(dsn) as conn:
        df = pd.read_sql(
            "SELECT user_id, note_id, created_at FROM user_like ORDER BY created_at",
            conn,
        )
    print(f"  加载 {len(df):,} 条交互")
    return df


def time_split(
    df: pd.DataFrame, test_ratio: float = DEFAULT_TEST_RATIO
) -> tuple[dict[int, set[int]], dict[int, set[int]]]:
    """按用户把末尾 ``test_ratio`` 交互划入测试集，返回训练/测试集合字典。

    少于五条的用户全留在训练；假定输入已按时间排序且不校验比例。无 I/O，重复物品会
    被集合去重，相同输入顺序下可重复。
    """
    train: dict[int, set[int]] = defaultdict(set)
    test: dict[int, set[int]] = defaultdict(set)
    for uid, group in df.groupby("user_id"):
        n = len(group)
        if n < 5:
            for nid in group.note_id:
                train[uid].add(int(nid))
            continue
        split_idx = int(n * (1 - test_ratio))
        train_notes = group.note_id.iloc[:split_idx]
        test_notes = group.note_id.iloc[split_idx:]
        for nid in train_notes:
            train[uid].add(int(nid))
        for nid in test_notes:
            test[uid].add(int(nid))
    return dict(train), dict(test)


def hot_baseline(
    train: dict[int, set[int]], k: int = DEFAULT_K
) -> dict[int, list[int]]:
    """按训练用户覆盖数生成全局 Top-K，并为每个训练用户返回同一列表。

    Args:
        train: ``user_id -> 已交互物品集合`` 的训练切分。
        k: 榜单截断长度，默认 DEFAULT_K。

    Returns:
        dict: 每个训练用户映射到同一份全局热门列表（按覆盖用户数降序，
        并列顺序由 dict 迭代序决定）。

    Note:
        无 I/O；所有用户共享同一列表对象，调用方不得原地修改返回列表。
    """
    note_pop = defaultdict(int)
    for uid, nids in train.items():
        for nid in nids:
            note_pop[nid] += 1
    hot_notes = sorted(note_pop.keys(), key=lambda n: note_pop[n], reverse=True)[:k]
    return {uid: hot_notes for uid in train}


def cf_baseline(train: dict[int, set[int]], k: int = DEFAULT_K) -> dict[int, list[int]]:
    """按用户内物品共现计分，返回每个用户未交互物品 Top-K。

    无外部副作用；并列项顺序受集合迭代影响，跨解释器环境不保证严格一致。
    """
    note_users: dict[int, set[int]] = defaultdict(set)
    for uid, nids in train.items():
        for nid in nids:
            note_users[nid].add(uid)

    co_occur: dict[tuple[int, int], int] = defaultdict(int)
    for uid, nids in train.items():
        nids_list = list(nids)
        for i in range(len(nids_list)):
            for j in range(i + 1, len(nids_list)):
                co_occur[(nids_list[i], nids_list[j])] += 1
                co_occur[(nids_list[j], nids_list[i])] += 1

    # 候选索引按 note 组织共现次数，避免为每个用户遍历全量共现对
    # （原实现 O(用户×物品×共现对) 退化为 O(总共现邻居数)）；键的插入顺序
    # 与 co_occur 一致，保证并列项排序结果不变。
    note_neighbors: dict[int, dict[int, int]] = defaultdict(dict)
    for (a, b), cnt in co_occur.items():
        note_neighbors[a][b] = cnt

    recommendations: dict[int, list[int]] = {}
    for uid in tqdm(train, desc="ItemCF召回"):
        scores: dict[int, int] = defaultdict(int)
        for nid in train[uid]:
            for other, cnt in note_neighbors.get(nid, {}).items():
                if other not in train[uid]:
                    scores[other] += cnt
        top_k = sorted(scores.keys(), key=lambda n: scores[n], reverse=True)[:k]
        recommendations[uid] = top_k
    return recommendations


def ndcg_at_k(recommended: list[int], ground_truth: set[int], k: int) -> float:
    """计算二值相关性的 NDCG@K。

    Args:
        recommended: 按分数降序的推荐物品列表。
        ground_truth: 真值物品集合。
        k: 截断位置，截断外命中不计增益。

    Returns:
        float: NDCG 值 ∈ [0,1]；真值为空或 IDCG 为 0 时返回 0.0（防除零）。

    Note:
        无 I/O；二值增益下 DCG/IDCG 仅由命中位置决定。
    """
    dcg = 0.0
    for i, nid in enumerate(recommended[:k]):
        if nid in ground_truth:
            dcg += 1.0 / math.log2(i + 2)
    ideal_len = min(len(ground_truth), k)
    idcg = sum(1.0 / math.log2(i + 2) for i in range(ideal_len))
    return dcg / idcg if idcg > 0 else 0.0


def hit_rate_at_k(recommended: list[int], ground_truth: set[int], k: int) -> float:
    """判定 Top-K 内是否存在任一命中。

    Args:
        recommended: 按分数降序的推荐物品列表。
        ground_truth: 真值物品集合。
        k: 截断位置，截断外命中不算。

    Returns:
        float: 命中返回 1.0，否则 0.0；不区分命中个数。

    Note:
        函数纯净，无 I/O 与副作用。
    """
    return 1.0 if any(nid in ground_truth for nid in recommended[:k]) else 0.0


def recall_at_k(recommended: list[int], ground_truth: set[int], k: int) -> float:
    """计算 Top-K 命中占真值总数的比例。

    Args:
        recommended: 按分数降序的推荐物品列表。
        ground_truth: 真值物品集合。
        k: 截断位置。

    Returns:
        float: 命中数 / |真值|；真值为空时返回 0.0（分母下限 1 防除零）。

    Note:
        无副作用；与 HitRate 的区别在于度量召回的完整度而非存在性。
    """
    hits = sum(1 for nid in recommended[:k] if nid in ground_truth)
    return hits / max(len(ground_truth), 1)


def evaluate(k: int = DEFAULT_K, test_ratio: float = DEFAULT_TEST_RATIO) -> None:
    """加载交互、时间切分并打印三类召回的平均离线指标。

    ``k`` 为截断长度，``test_ratio`` 为留出比例；无交互时返回 ``None``。只读 PG/Redis，
    连接或计算异常传播；同一存储快照可重复运行。
    """
    # 先按事件时间留后切分，避免用未来点赞训练当前推荐。
    print("[1/4] 加载交互数据...")
    df = load_interactions()
    if df.empty:
        print("  ⚠️ 无交互数据，请先运行import脚本")
        return

    print(f"[2/4] 时间切分 (test_ratio={test_ratio})...")
    train, test = time_split(df, test_ratio)
    print(f"  训练用户: {len(train):,}, 测试用户: {len(test):,}")

    eval_users = {uid: test[uid] for uid in test if len(test[uid]) > 0 and uid in train}
    print(f"  评估用户: {len(eval_users):,}")

    # 仅对同时有训练历史和测试真值的用户聚合指标。
    results: dict[str, dict[str, float]] = {}
    for name, rec_fn in [
        ("热门baseline", lambda: hot_baseline(train, k)),
        ("ItemCF", lambda: cf_baseline(train, k)),
    ]:
        print(f"\n[3/4] {name} 召回 (k={k})...")
        recs = rec_fn()
        ndcgs, hits, recalls = [], [], []
        for uid, gt in tqdm(eval_users.items(), desc=f"评估{name}"):
            recommended = recs.get(uid, [])
            ndcgs.append(ndcg_at_k(recommended, gt, k))
            hits.append(hit_rate_at_k(recommended, gt, k))
            recalls.append(recall_at_k(recommended, gt, k))
        results[name] = {
            "NDCG@K": sum(ndcgs) / len(ndcgs) if ndcgs else 0,
            "HitRate@K": sum(hits) / len(hits) if hits else 0,
            "Recall@K": sum(recalls) / len(recalls) if recalls else 0,
        }

    # 用同一真值评估在线热榜，确保结果可与离线基线横向比较。
    print("\n[4/4] 从Redis读取热度ZSet评估...")
    with get_redis_conn() as r:
        # Redis ZSet 分数越高越热，必须倒序读取；zrange 会误评最冷物料。
        hot_redis = r.zrevrange("rec:hot:last_24h", 0, k - 1)
        hot_redis = [int(x) for x in hot_redis]
    ndcgs, hits, recalls = [], [], []
    for uid, gt in eval_users.items():
        ndcgs.append(ndcg_at_k(hot_redis, gt, k))
        hits.append(hit_rate_at_k(hot_redis, gt, k))
        recalls.append(recall_at_k(hot_redis, gt, k))
    results["Redis热榜"] = {
        "NDCG@K": sum(ndcgs) / len(ndcgs) if ndcgs else 0,
        "HitRate@K": sum(hits) / len(hits) if hits else 0,
        "Recall@K": sum(recalls) / len(recalls) if recalls else 0,
    }

    print("\n" + "=" * 60)
    print(
        f"{'方法':<20} {'NDCG@' + str(k):<15} {'HitRate@' + str(k):<15} {'Recall@' + str(k):<15}"
    )
    print("-" * 60)
    for name, metrics in results.items():
        print(
            f"{name:<20} {metrics['NDCG@K']:<15.4f} {metrics['HitRate@K']:<15.4f} {metrics['Recall@K']:<15.4f}"
        )
    print("=" * 60)


def main(argv: list[str] | None = None) -> int:
    """解析 ``--k/--test-ratio`` 并运行评估；``test_ratio`` 超出 (0,1) 时退出码 2。

    参数错误由 ``parser.error`` 以退出码 2 终止；数据库/计算异常由 ``evaluate`` 传播。
    """
    parser = argparse.ArgumentParser(description="离线推荐评估")
    parser.add_argument("--k", type=int, default=DEFAULT_K, help="Top-K")
    parser.add_argument(
        "--test-ratio", type=float, default=DEFAULT_TEST_RATIO, help="测试集比例(0~1)"
    )
    args = parser.parse_args(argv)
    # test_ratio 必须是严格开区间 (0,1)：0 会让测试集为空，>=1 会让训练集为空，
    # 两者都会让评估失真，边界处直接拒绝。
    if not 0.0 < args.test_ratio < 1.0:
        parser.error(f"--test-ratio 必须在 (0, 1) 区间内，实际: {args.test_ratio}")
    evaluate(args.k, args.test_ratio)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
