"""把新笔记与新用户投影到 Redis 冷启动召回键的维护脚本。

从 ``backend/scripts`` 运行，读取 PostgreSQL 中公开已审核笔记、标签和近期用户，向
``rec:cold_start:new_notes``、``rec:cold_start:new_user`` 及用户兴趣 ZSet 写数据；
时间越新 score 越高。函数不修改 PG，Redis pipeline 写入不是跨键事务。相同快照重跑
会覆盖相同成员分数，基本幂等，但不会清除已不在本次 Top-N 内的历史成员。
"""

from __future__ import annotations

import argparse
import time

import pandas as pd
from tqdm import tqdm

from import_common import DEFAULT_PG_DSN, get_pg_conn, get_redis_conn

DEFAULT_TOP_N = 5000


def fill_cold_start(top_n: int = DEFAULT_TOP_N) -> None:
    """读取最近 ``top_n`` 条笔记并填充冷启动笔记、用户和标签兴趣键。

    返回 ``None`` 并打印计数；PG/Redis 异常原样传播。重复执行覆盖相同成员 score，
    中途失败可能仅提交部分 pipeline，且没有跨存储回滚。
    """
    # 阶段一：只从事实库选择可公开推荐的候选，隔离待审核和私密内容。
    print(f"[1/4] 加载最新笔记(top {top_n})...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        notes = pd.read_sql(
            """
            SELECT n.id, n.created_at, n.user_id,
                   array_agg(nt.tag) FILTER (WHERE nt.tag IS NOT NULL) AS tags
            FROM note n
            LEFT JOIN note_tag nt ON n.id = nt.note_id
            WHERE n.status = 'APPROVED' AND n.visibility = 'PUBLIC'
            GROUP BY n.id
            ORDER BY n.created_at DESC
            LIMIT %s
        """,
            conn,
            params=(top_n,),
        )
    print(f"  笔记数: {len(notes):,}")
    if notes.empty:
        print("  ⚠️ 无笔记数据，请先运行import脚本")
        return

    print("[2/4] 填充 rec:cold_start:new_notes ZSet...")
    # 阶段二：按创建时间和标签语义投影为召回 ZSet，供在线冷启动链路读取。
    with get_redis_conn() as r:
        pipe = r.pipeline(transaction=False)
        pipe.delete("rec:cold_start:new_notes")
        now = time.time()
        for _, row in tqdm(notes.iterrows(), total=len(notes), desc="冷启动笔记"):
            nid = int(row.id)
            created_ts = pd.Timestamp(row.created_at).timestamp()
            ttl_score = now - created_ts
            pipe.zadd("rec:cold_start:new_notes", {str(nid): float(ttl_score)})
        pipe.execute()
        cold_count = r.zcard("rec:cold_start:new_notes")
        print(f"  ✅ 冷启动笔记: {cold_count}")

    print("[3/4] 填充用户标签兴趣 user:*:tag_interests ZSet...")
    with get_redis_conn() as r:
        pipe = r.pipeline(transaction=False)
        user_tags: dict[int, dict[str, int]] = {}
        for _, row in notes.iterrows():
            uid = int(row.user_id)
            tags = row.tags if isinstance(row.tags, list) else []
            if not tags:
                continue
            for tag in tags:
                tag = str(tag).strip()
                if tag:
                    user_tags.setdefault(uid, {}).setdefault(tag, 0)
                    user_tags[uid][tag] += 1

        written = 0
        for uid, tags in tqdm(user_tags.items(), desc="用户标签兴趣"):
            key = f"user:{uid}:tag_interests"
            pipe.delete(key)
            for tag, weight in tags.items():
                pipe.zadd(key, {tag: float(weight)})
            written += 1
            if written % 1000 == 0:
                pipe.execute()
                pipe = r.pipeline(transaction=False)
        pipe.execute()
        print(f"  ✅ 用户标签兴趣: {written:,} 个用户")

    print("[4/4] 填充用户关注集合 user:*:following + 粉丝集合...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        follows = pd.read_sql("SELECT follower_id, followee_id FROM follow", conn)
    if not follows.empty:
        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            follow_count = 0
            for _, row in tqdm(follows.iterrows(), total=len(follows), desc="关注集合"):
                fid = int(row.follower_id)
                eid = int(row.followee_id)
                pipe.sadd(f"user:{fid}:following", str(eid))
                pipe.sadd(f"user:{eid}:followers", str(fid))
                follow_count += 1
                if follow_count % 5000 == 0:
                    pipe.execute()
                    pipe = r.pipeline(transaction=False)
            pipe.execute()
            print(f"  ✅ 关注关系: {follow_count:,} 条")
    else:
        print("  ⚠️ 无关注数据，跳过")

    with get_redis_conn() as r:
        cold_size = r.zcard("rec:cold_start:new_notes")
        hot_size = r.zcard("rec:hot:last_24h")
        tag_users = len(r.keys("user:*:tag_interests"))
        following_sets = len(r.keys("user:*:following"))

    print("\n" + "=" * 60)
    print("✅ 冷启动数据填充完成！")
    print(f"  冷启动笔记(rec:cold_start:new_notes): {cold_size}")
    print(f"  热门笔记(rec:hot:last_24h): {hot_size}")
    print(f"  用户标签兴趣(user:*:tag_interests): {tag_users}")
    print(f"  用户关注集合(user:*:following): {following_sets}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="冷启动数据填充")
    parser.add_argument(
        "--top-n", type=int, default=DEFAULT_TOP_N, help="填充最新N条笔记"
    )
    args = parser.parse_args()
    fill_cold_start(args.top_n)
