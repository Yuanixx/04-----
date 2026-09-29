"""导入后的 PostgreSQL/Redis 数据质量只读验证脚本。

从 ``backend/scripts`` 运行，读取核心表计数、孤立外键、标签/点赞覆盖率，以及 Redis
热榜、热词、用户向量和笔记统计键并打印报告。无文件输出或存储写入；异常原样传播。
警告表示推荐可能退化，孤立外键打印为错误；函数返回 0（无错误）或 1（存在孤立外键），
CLI 以该状态码退出，便于编排脚本判断导入是否可接受。
"""

from __future__ import annotations

import sys

from import_common import get_pg_conn, get_redis_conn


def verify_import() -> int:
    """汇总表、外键、覆盖率和 Redis 投影检查，返回 0（无错误）或 1（存在孤立外键）。

    仅查询 PG/Redis；连接/schema 异常传播，不做修复或回滚。通配键查询在大实例可能
    产生额外扫描开销。空表/空键只打印 ⚠️ 警告，不视为失败。
    """
    checks = []
    has_errors = False

    print("=" * 60)
    print("导入验证报告")
    print("=" * 60)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print("\n[PG 表行数]")
        tables = [
            "cc_user",
            "note",
            "note_image",
            "note_tag",
            "category",
            "user_like",
            "user_favorite",
            "comment",
            "follow",
        ]
        for table in tables:
            cur.execute(f"SELECT count(*) FROM {table}")
            count = cur.fetchone()[0]
            status = "✅" if count > 0 else "⚠️"
            print(f"  {status} {table}: {count:,}")
            checks.append(("pg", table, count))

        print("\n[外键一致性]")
        cur.execute(
            "SELECT count(*) FROM note n LEFT JOIN cc_user u ON n.user_id = u.id WHERE u.id IS NULL"
        )
        orphan_notes = cur.fetchone()[0]
        print(
            f"  {'✅' if orphan_notes == 0 else '❌'} 孤立笔记(note.user_id无对应用户): {orphan_notes}"
        )
        if orphan_notes > 0:
            has_errors = True

        cur.execute(
            "SELECT count(*) FROM comment c LEFT JOIN note n ON c.note_id = n.id WHERE n.id IS NULL"
        )
        orphan_comments = cur.fetchone()[0]
        print(
            f"  {'✅' if orphan_comments == 0 else '❌'} 孤立评论(comment.note_id无对应笔记): {orphan_comments}"
        )
        if orphan_comments > 0:
            has_errors = True

        print("\n[标签覆盖]")
        cur.execute("SELECT count(DISTINCT note_id) FROM note_tag")
        tagged_notes = cur.fetchone()[0]
        cur.execute("SELECT count(*) FROM note")
        total_notes = cur.fetchone()[0]
        tag_ratio = tagged_notes / max(total_notes, 1) * 100
        print(
            f"  {'✅' if tag_ratio > 10 else '⚠️'} 有标签的笔记: {tagged_notes}/{total_notes} ({tag_ratio:.1f}%)"
        )

        print("\n[点赞密度]")
        cur.execute("SELECT count(DISTINCT user_id) FROM user_like")
        active_users = cur.fetchone()[0]
        cur.execute("SELECT count(*) FROM cc_user")
        total_users = cur.fetchone()[0]
        active_ratio = active_users / max(total_users, 1) * 100
        print(
            f"  {'✅' if active_ratio > 30 else '⚠️'} 活跃用户(有点赞): {active_users}/{total_users} ({active_ratio:.1f}%)"
        )

    print("\n[Redis 键检查]")
    with get_redis_conn() as r:
        hot_count = r.zcard("rec:hot:last_24h")
        print(f"  {'✅' if hot_count > 0 else '⚠️'} rec:hot:last_24h: {hot_count}")
        search_hot = r.zcard("search:hot_queries")
        print(f"  {'✅' if search_hot > 0 else '⚠️'} search:hot_queries: {search_hot}")
        vector_keys = len(r.keys("rec:vector:user:*"))
        print(
            f"  {'✅' if vector_keys > 0 else '⚠️'} rec:vector:user:*: {vector_keys} 个用户向量"
        )
        stats_keys = len(r.keys("note:*:stats"))
        print(
            f"  {'✅' if stats_keys > 0 else '⚠️'} note:*:stats: {stats_keys} 个笔记统计"
        )

    print("\n" + "=" * 60)
    print("验证完成。⚠️表示该表/键为空，不影响系统运行但推荐功能可能退化。")
    print("❌表示外键不一致，需要修复导入逻辑。")
    print("=" * 60)
    return 1 if has_errors else 0


if __name__ == "__main__":
    sys.exit(verify_import())
