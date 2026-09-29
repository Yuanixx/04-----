"""验证 PostgreSQL、Redis 连接及最低数据可用性的只读冒烟脚本。

从 ``backend/scripts`` 运行，读取核心表计数、推荐热榜/热词和一个笔记的 Redis 投影，
输出终端报告并以 0/1 表示结果。它不写存储；连接异常转为失败状态。同一快照可重复，
空 ``cc_user``、``note`` 或热榜会判失败。
"""

from __future__ import annotations

import psycopg2
import redis

from import_common import get_pg_conn, get_redis_conn


def verify_data_health() -> int:
    """执行 PG、Redis 和跨存储抽样检查并返回 0（通过）或 1（失败）。

    无参数，只读存储并打印；各阶段异常被捕获以尽量完成报告，不承担修复或回滚。
    """
    print("=" * 60)
    print("RecSys 冒烟测试")
    print("=" * 60)

    all_pass = True

    print("\n[1] 测试PostgreSQL连接...")
    try:
        with get_pg_conn() as conn:
            cur = conn.cursor()
            cur.execute("SELECT 1")
            print("  ✅ PG连接成功")
            for table in [
                "cc_user",
                "note",
                "user_like",
                "follow",
                "comment",
                "note_tag",
                "category",
            ]:
                cur.execute(f"SELECT count(*) FROM {table}")
                count = cur.fetchone()[0]
                status = "✅" if count > 0 else "⚠️ 空"
                print(f"  {status} {table}: {count:,} 行")
                if count == 0 and table in ("cc_user", "note"):
                    all_pass = False
    except (psycopg2.Error, OSError) as e:
        print(f"  ❌ PG连接失败: {e}")
        all_pass = False

    print("\n[2] 测试Redis连接...")
    try:
        with get_redis_conn() as r:
            r.ping()
            print("  ✅ Redis连接成功")
            hot_count = r.zcard("rec:hot:last_24h")
            print(
                f"  {'✅' if hot_count > 0 else '⚠️ 空'} rec:hot:last_24h: {hot_count} 条"
            )
            search_hot = r.zcard("search:hot_queries")
            print(
                f"  {'✅' if search_hot > 0 else '⚠️ 空'} search:hot_queries: {search_hot} 条"
            )
            if hot_count == 0:
                all_pass = False
    except (redis.exceptions.RedisError, OSError) as e:
        print(f"  ❌ Redis连接失败: {e}")
        all_pass = False

    print("\n[3] 抽样数据一致性校验...")
    try:
        with get_pg_conn() as conn:
            cur = conn.cursor()
            cur.execute("SELECT id FROM note LIMIT 1")
            row = cur.fetchone()
            if row:
                nid = row[0]
                with get_redis_conn() as r:
                    stats = r.hgetall(f"note:{nid}:stats")
                    like_str = r.get(f"note:{nid}:like_count")
                    print(f"  笔记 {nid}:")
                    print("    PG存在 ✅")
                    print(f"    Redis stats: {'✅' if stats else '⚠️ 空'} {stats}")
                    print(
                        f"    Redis like_count: {'✅' if like_str else '⚠️ 空'} {like_str}"
                    )
    except (psycopg2.Error, redis.exceptions.RedisError, OSError) as e:
        print(f"  ❌ 一致性校验失败: {e}")

    print("\n" + "=" * 60)
    if all_pass:
        print("✅ 冒烟测试通过！可以启动后端API。")
    else:
        print("⚠️ 部分检查未通过，请先运行导入脚本填充数据。")
    print("=" * 60)
    return 0 if all_pass else 1


if __name__ == "__main__":
    import sys

    sys.exit(verify_data_health())
