#!/usr/bin/env python3
"""从 PostgreSQL 已审核笔记生成本地 Redis 排序特征 fixture。

除 ``created_at`` 和用户动作计数外，计数/比率/活跃值都是由 ID 确定性派生的伪数据；脚本
只用于本地集成环境，不迁移生产行为聚合。连接参数固定为 localhost 开发凭据，不能直接用于生产。
"""

import json
import random
import sys
from datetime import datetime, timezone
from pathlib import Path

try:
    import redis
    import psycopg2
except ImportError:
    print("需要: pip install redis psycopg2-binary")
    sys.exit(1)

PG = dict(
    host="localhost", port=5432, dbname="recsys", user="recsys", password="recsys123"
)
REDIS_URL = "redis://localhost:6379/0"

# 热榜分权重唯一来源：backend/ts-app/src/recommend/feature-contracts/hot-score-v1.json，
# 与 TS 在线投影（behavior-state-projector）共用同一契约，禁止在本文件单独改权重。
HOT_SCORE_CONTRACT = (
    Path(__file__).resolve().parents[2]
    / "backend"
    / "ts-app"
    / "src"
    / "recommend"
    / "feature-contracts"
    / "hot-score-v1.json"
)


def load_hot_score_weights() -> dict[str, float]:
    """读取热榜分权重契约；文件缺失或格式非法时抛错，避免静默使用过期权重。"""
    with open(HOT_SCORE_CONTRACT, encoding="utf-8") as f:
        weights = json.load(f)["weights"]
    return {k: float(v) for k, v in weights.items()}


HOT_SCORE_WEIGHTS = load_hot_score_weights()


def stable_score(note_id: int, seed: int = 42) -> dict[str, int | float | str]:
    """为 note_id 生成确定性特征分数，便于可复现地灌入特征库。

    Args:
        note_id: 笔记 ID，与 seed 共同决定随机序列。
        seed: 随机种子，默认 42。

    Returns:
        dict: 曝光/CTR/互动等指标字典，量纲取真实日志量级（曝光数百~数千、
        CTR 2%~15%、互动/曝光比逐级递减）。

    Note:
        纯函数：random.Random 以 (seed+note_id) 播种，跨进程可复现；
        仅用于本地集成，不是任何生产聚合的替代。
    """
    # 各指标区间取真实日志量级的量纲：曝光数百~数千、CTR 2%~15%、
    # 互动/曝光比逐级递减；仅用于本地集成，不是任何生产聚合的替代。
    rng = random.Random(seed + note_id)
    exposure = rng.randint(50, 5000)
    ctr = rng.uniform(0.02, 0.15)
    click = int(exposure * ctr)
    like = int(click * rng.uniform(0.05, 0.25))
    collect = int(click * rng.uniform(0.01, 0.08))
    comment = int(click * rng.uniform(0.005, 0.05))
    share = int(click * rng.uniform(0.001, 0.02))
    dwell = int(click * rng.uniform(5, 45))
    return {
        "exposure_count": exposure,
        "click_count": click,
        "like_count": like,
        "collect_count": collect,
        "comment_count": comment,
        "share_count": share,
        "total_dwell": dwell,
        "ctr_1h": round(ctr * rng.uniform(0.8, 1.2), 6),
        "ctr_24h": round(ctr, 6),
        "ctr_7d": round(ctr * rng.uniform(0.7, 1.1), 6),
        "created_at": str(int(datetime.now(timezone.utc).timestamp() * 1000)),
    }


def main() -> None:
    """连接外部特征存储并批量写入种子数据。"""
    # 选择 RESP2，避免依赖较旧本地 Redis 部署可能不支持的 RESP3。
    with redis.Redis(
        host="localhost", port=6379, decode_responses=True, protocol=2
    ) as r:
        r.ping()
        print("Redis OK")

        with psycopg2.connect(**PG) as conn:
            cur = conn.cursor()
            cur.execute(
                "SELECT id, user_id, category_id, title FROM note WHERE status = 'APPROVED'"
            )
            notes = cur.fetchall()
            print(f"找到 {len(notes)} 条 APPROVED 笔记")

            for i, (note_id, user_id, category_id, title) in enumerate(notes):
                stats = stable_score(note_id)
                stats_key = f"note:{note_id}:stats"
                # 逐字段写入以兼容较旧 redis-py API，避免一次 hset 的 mapping 参数差异。
                for k, v in stats.items():
                    r.hset(stats_key, k, str(v))

                # 热榜分权重来自 hot-score-v1.json 契约（like=1, comment=2, collect=3,
                # share=2；click 不参与热榜分），与 TS 在线投影共用同一来源。
                hot_score = (
                    stats["like_count"] * HOT_SCORE_WEIGHTS["like"]
                    + stats["comment_count"] * HOT_SCORE_WEIGHTS["comment"]
                    + stats["collect_count"] * HOT_SCORE_WEIGHTS["collect"]
                    + stats["share_count"] * HOT_SCORE_WEIGHTS["share"]
                )
                r.zadd("rec:hot:last_24h", {str(note_id): hot_score})
                if stats["exposure_count"] < 200:
                    r.zadd("rec:cold:tier1", {str(note_id): float(stats["created_at"])})
                if category_id:
                    r.hset(f"note:{note_id}:meta", "category_id", str(category_id))
                if (i + 1) % 20 == 0:
                    print(f"  已写入 {i + 1}/{len(notes)}")

            cur.execute("SELECT DISTINCT user_id FROM note WHERE status = 'APPROVED'")
            user_ids = [row[0] for row in cur.fetchall()]
            for uid in user_ids:
                if uid is None:
                    continue
                r.hset(f"user:{uid}:stats", "7d_actions", str(random.randint(10, 500)))
                r.hset(
                    f"user:{uid}:stats", "total_clicks", str(random.randint(50, 2000))
                )
                r.hset(f"user:{uid}:stats", "total_likes", str(random.randint(5, 200)))
                r.set(f"user:{uid}:7d_actions", str(random.randint(10, 500)))
                for tag, score in [
                    ("美食", 3.0),
                    ("旅行", 2.0),
                    ("穿搭", 1.5),
                    ("摄影", 1.0),
                    ("生活", 0.8),
                ]:
                    r.zadd(f"user:{uid}:tag_interests", {tag: score})

            sample_id = notes[0][0] if notes else None
            if sample_id:
                sample = r.hgetall(f"note:{sample_id}:stats")
                hot_count = r.zcard("rec:hot:last_24h")
                print(f"特征存储灌入完成 热门池={hot_count} 样例={sample}")


if __name__ == "__main__":
    main()
