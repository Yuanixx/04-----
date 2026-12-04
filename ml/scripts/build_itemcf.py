#!/usr/bin/env python3
"""ItemCF 离线相似度作业：把行为流折算成可下发的物品相似度表。

为什么需要它：在线 `item-cf-recall.ts` 只能基于近期行为的即时共现，覆盖面受限于
会话长度；离线作业可以在全量时间窗上做带时间衰减的共现统计，产出稳定的 top-K
相似表，供召回通道按 note 直接查表，避免每次请求都扫行为。

算法与不变量：
- 只使用明确正反馈事件（click/like/collect/comment/share），曝光不参与共现；
- 同一用户的物品序列按时间升序，只统计窗口内先后出现的物品对（无向，去自环）；
- 每个物品对权重按时间差指数衰减 ``exp(-Δt / half_life_hours)``，近期共现更重要；
- 相似度用余弦归一 ``cooc(i,j) / sqrt(count_i * count_j)``，抑制热门物品垄断；
- 每个物品保留 top-K，按 ``(score desc, item asc)`` 排序，保证同输入逐字节一致。

输出 ``itemcf_similarity.json``：schema、参数、覆盖率统计与相似表；
``quality`` 字段用于判断作业是否值得下发（物品覆盖率和平均相似度都是硬指标）。

运行示例::

    python ml/scripts/build_itemcf.py \\
        --interactions interactions.csv --out itemcf_similarity.json --top-k 50
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.baseline_data import (  # noqa: E402 - 需先插入 ml 根到 sys.path
    POSITIVE_EVENT_TYPES,
    validate_interactions,
)

SCHEMA_VERSION = "itemcf-v1"
DEFAULT_TOP_K = 50
DEFAULT_MIN_COOCCUR = 1
DEFAULT_HALF_LIFE_HOURS = 72.0
# 同一用户序列内只考虑相邻 window 个正反馈，避免长序列产生 O(n^2) 噪声对。
DEFAULT_SEQUENCE_WINDOW = 20


def _load_rows(path: Path) -> list[dict[str, Any]]:
    """读取规范交互 CSV 并过滤为非正反馈事件。

    Args:
        path: ``interactions.csv`` 路径。

    Returns:
        list[dict]: 仅含正反馈事件的行，附带整数时间戳。

    Raises:
        ValueError: 契约校验失败（缺列、非法事件类型、空 ID）。
    """
    import pandas as pd

    frame = pd.read_csv(path)
    data = validate_interactions(frame, min_rows=1)
    positive = data[data["event_type"].isin(sorted(POSITIVE_EVENT_TYPES))].copy()
    records: list[dict[str, Any]] = []
    for row in positive.itertuples(index=False):
        try:
            timestamp = int(float(getattr(row, "timestamp")))
        except (TypeError, ValueError):
            timestamp = 0
        records.append(
            {
                "user_id": str(getattr(row, "user_id")),
                "note_id": str(getattr(row, "note_id")),
                "timestamp": timestamp,
            }
        )
    return records


def build_similarity(
    records: Sequence[Mapping[str, Any]],
    *,
    top_k: int = DEFAULT_TOP_K,
    min_cooccur: int = DEFAULT_MIN_COOCCUR,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    sequence_window: int = DEFAULT_SEQUENCE_WINDOW,
) -> dict[str, Any]:
    """在正反馈序列上计算 top-K 物品相似表。

    Args:
        records: 含 ``user_id``/``note_id``/``timestamp`` 的正反馈事件。
        top_k: 每个物品保留的相似邻居数。
        min_cooccur: 物品对的最小共现次数，过滤偶发噪声。
        half_life_hours: 时间衰减半衰期，越大表示越不敏感于时间差。
        sequence_window: 单用户序列内参与配对的相邻事件窗口。

    Returns:
        dict: ``{"schema", "params", "stats", "similarities", "quality"}``；
        ``similarities`` 为 ``note_id -> [[neighbor_id, score], ...]``。

    Note:
        纯内存计算，不写文件；结果顺序确定，可直接作为 artifact 比对。
    """
    if top_k <= 0:
        raise ValueError("top_k 必须为正整数")
    if half_life_hours <= 0:
        raise ValueError("half_life_hours 必须为正数")

    sequences: dict[str, list[tuple[int, str]]] = defaultdict(list)
    for record in records:
        sequences[str(record["user_id"])].append(
            (int(record["timestamp"]), str(record["note_id"]))
        )

    cooccur_weight: dict[tuple[str, str], float] = defaultdict(float)
    cooccur_count: dict[tuple[str, str], int] = defaultdict(int)
    item_counts: dict[str, int] = defaultdict(int)
    decay_lambda = math.log(2.0) / (half_life_hours * 3600.0)

    for items in sequences.values():
        items.sort(key=lambda item: (item[0], item[1]))
        # 同一用户同一物品只保留首次正反馈，避免重复互动放大自相关。
        seen: dict[str, int] = {}
        ordered: list[tuple[int, str]] = []
        for timestamp, note_id in items:
            if note_id in seen:
                continue
            seen[note_id] = timestamp
            ordered.append((timestamp, note_id))
            item_counts[note_id] += 1
        for index, (timestamp_i, note_i) in enumerate(ordered):
            end = min(index + sequence_window + 1, len(ordered))
            for j in range(index + 1, end):
                timestamp_j, note_j = ordered[j]
                if note_i == note_j:
                    continue
                delta = abs(timestamp_j - timestamp_i)
                weight = math.exp(-decay_lambda * delta)
                key = (note_i, note_j) if note_i < note_j else (note_j, note_i)
                cooccur_weight[key] += weight
                cooccur_count[key] += 1

    neighbors: dict[str, list[tuple[float, str]]] = defaultdict(list)
    for (left, right), weight in cooccur_weight.items():
        # 过滤门槛比较「共现次数」而非衰减后的权重：衰减权重恒小于 1，
        # 用它做阈值会把所有跨小时的真实共现都误杀。
        if cooccur_count[(left, right)] < min_cooccur:
            continue
        denominator = math.sqrt(item_counts[left] * item_counts[right])
        if denominator <= 0:
            continue
        score = weight / denominator
        neighbors[left].append((score, right))
        neighbors[right].append((score, left))

    similarities: dict[str, list[list[Any]]] = {}
    total_pairs = 0
    score_sum = 0.0
    for note_id in sorted(neighbors):
        ranked = sorted(neighbors[note_id], key=lambda item: (-item[0], item[1]))[:top_k]
        similarities[note_id] = [[other, round(score, 6)] for score, other in ranked]
        total_pairs += len(ranked)
        score_sum += sum(score for score, _ in ranked)

    items_with_neighbors = len(similarities)
    all_items = len(item_counts)
    coverage = items_with_neighbors / all_items if all_items else 0.0
    mean_score = score_sum / total_pairs if total_pairs else 0.0

    return {
        "schema": SCHEMA_VERSION,
        "params": {
            "top_k": top_k,
            "min_cooccur": min_cooccur,
            "half_life_hours": half_life_hours,
            "sequence_window": sequence_window,
            "positive_event_types": sorted(POSITIVE_EVENT_TYPES),
        },
        "stats": {
            "events": len(records),
            "users": len(sequences),
            "items": all_items,
            "items_with_neighbors": items_with_neighbors,
            "pairs": total_pairs,
        },
        "quality": {
            "item_coverage": round(coverage, 6),
            "mean_similarity": round(mean_score, 6),
            "passes_gate": bool(coverage >= 0.6 and mean_score > 0.0),
        },
        "similarities": similarities,
    }


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="ItemCF 离线相似度作业")
    parser.add_argument("--interactions", type=Path, required=True, help="规范交互 CSV")
    parser.add_argument("--out", type=Path, required=True, help="输出相似度 JSON")
    parser.add_argument("--top-k", type=int, default=DEFAULT_TOP_K, help="每物品邻居数")
    parser.add_argument(
        "--min-cooccur", type=int, default=DEFAULT_MIN_COOCCUR, help="最小共现权重"
    )
    parser.add_argument(
        "--half-life-hours",
        type=float,
        default=DEFAULT_HALF_LIFE_HOURS,
        help="时间衰减半衰期（小时）",
    )
    parser.add_argument(
        "--sequence-window",
        type=int,
        default=DEFAULT_SEQUENCE_WINDOW,
        help="单用户序列配对窗口",
    )
    parser.add_argument(
        "--min-coverage",
        type=float,
        default=0.3,
        help="物品覆盖率下限，低于该值以非零码退出",
    )
    parser.add_argument(
        "--redis-url",
        default=None,
        help="可选：写入该 Redis 的相似表，供在线 itemcf 召回直接查表",
    )
    parser.add_argument(
        "--redis-prefix",
        default="rec:itemcf:sim:",
        help="相似表键前缀，须与后端 ItemCFRecall 的 ITEMCF_SIM_PREFIX 一致",
    )
    parser.add_argument(
        "--redis-ttl-seconds",
        type=int,
        default=7 * 24 * 3600,
        help="相似表 TTL，过期后在线召回自动回退共现统计",
    )
    return parser.parse_args(argv)


def publish_to_redis(
    payload: Mapping[str, Any],
    redis_url: str,
    prefix: str,
    ttl_seconds: int,
) -> int:
    """把相似表写入 Redis ZSET，返回写入的键数量。

    Args:
        payload: ``build_similarity`` 的返回结构。
        redis_url: Redis 连接串。
        prefix: 键前缀。
        ttl_seconds: 过期时间；<=0 表示不设过期。

    Returns:
        int: 实际写入的键数量。

    Raises:
        RuntimeError: redis 客户端缺失或连接失败。
    """
    try:
        import redis
    except ImportError as exc:  # pragma: no cover - 依赖缺失路径
        raise RuntimeError("--redis-url 需要安装 redis 客户端") from exc

    client = redis.Redis.from_url(redis_url)
    written = 0
    try:
        pipeline = client.pipeline()
        for note_id, pairs in payload["similarities"].items():
            mapping = {str(other): float(score) for other, score in pairs}
            if not mapping:
                continue
            key = f"{prefix}{note_id}"
            pipeline.delete(key)
            pipeline.zadd(key, mapping)
            if ttl_seconds > 0:
                pipeline.expire(key, ttl_seconds)
            written += 1
        pipeline.execute()
    except Exception as exc:  # noqa: BLE001 - 连接错误需上抛为明确失败
        raise RuntimeError(f"写入 Redis 失败: {exc}") from exc
    finally:
        client.close()
    return written


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：计算相似表、写 JSON，并按覆盖率门禁返回退出码。"""
    args = parse_args(argv)
    records = _load_rows(args.interactions)
    if not records:
        raise SystemExit("交互数据里没有可用的正反馈事件")
    result = build_similarity(
        records,
        top_k=args.top_k,
        min_cooccur=args.min_cooccur,
        half_life_hours=args.half_life_hours,
        sequence_window=args.sequence_window,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    stats = result["stats"]
    quality = result["quality"]
    print(
        f"itemcf written to {args.out}: items={stats['items']} "
        f"with_neighbors={stats['items_with_neighbors']} pairs={stats['pairs']} "
        f"coverage={quality['item_coverage']} mean_sim={quality['mean_similarity']}"
    )
    if quality["item_coverage"] < args.min_coverage:
        print(
            f"物品覆盖率 {quality['item_coverage']} 低于门禁 {args.min_coverage}",
            file=sys.stderr,
        )
        return 1
    if args.redis_url:
        written = publish_to_redis(
            result, args.redis_url, args.redis_prefix, args.redis_ttl_seconds
        )
        print(f"published {written} similarity keys to redis prefix {args.redis_prefix}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
