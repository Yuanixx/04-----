"""把 PostgreSQL ``behavior_event`` 全表导出为 PIT join 输入 ``events.jsonl``。

从 ``backend/scripts`` 运行（或任意目录，脚本会自行补全该目录到导入路径），连接串
优先取 ``--db-url``，其次用 ``--db-user/--db-password`` 拼 ``localhost:5432/recsys``，
兜底读 ``PG_DSN`` 环境变量（``import_common.DEFAULT_PG_DSN``）。只读查询，不修改任何表。

输出每行 ``{user_id, note_id, event_type, timestamp_ms, meta:{watch_time, dwell_time,
position, scene, device_id}}``；``timestamp_ms`` 取 ``timestamp`` 的毫秒整数，
``watch_time/dwell_time`` 进入 ``meta``（单位秒，与 ``behavior_event`` 表一致），
其余非空列一并保留。``--limit`` 限制导出行数。

运行示例::

    python backend/scripts/export_behavior_events.py \\
        --db-url postgresql://recsys:recsys123@localhost:5432/recsys \\
        --out events.jsonl
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

# 直接执行 ``python backend/scripts/export_behavior_events.py`` 时补全导入路径；
# 从 ``backend/scripts`` 目录运行时已满足，无副作用。
_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from import_common import DEFAULT_PG_DSN, get_pg_conn  # noqa: E402

DEFAULT_OUT = Path(os.getenv("PIT_EVENTS_OUT", "events.jsonl"))
DEFAULT_LIMIT = 10_000_000

# 只读导出列；timestamp 转毫秒整数在 SQL 内完成，保证时间轴一致
EXPORT_QUERY = """
    SELECT
        user_id,
        note_id,
        event_type,
        watch_time,
        dwell_time,
        position,
        scene,
        device_id,
        (EXTRACT(EPOCH FROM timestamp) * 1000)::bigint AS timestamp_ms
    FROM behavior_event
    ORDER BY timestamp, id
    LIMIT %s
"""


def build_dsn(
    db_url: str | None = None,
    db_user: str | None = None,
    db_password: str | None = None,
) -> str:
    """按优先级拼连接串：显式 url > user/password > PG_DSN 环境变量。

    ``PG_DSN`` 在调用时读取（而非模块导入时），环境变量变更对后续调用生效。
    """
    if db_url:
        return db_url
    user = db_user or os.getenv("PG_USER", "")
    password = db_password if db_password is not None else os.getenv("PG_PASSWORD", "")
    if user:
        credential = f"{user}:{password}" if password else user
        return f"postgresql://{credential}@localhost:5432/recsys"
    return os.getenv("PG_DSN", DEFAULT_PG_DSN)


def export_behavior_events(
    out_path: Path | str,
    db_url: str | None = None,
    db_user: str | None = None,
    db_password: str | None = None,
    limit: int = 0,
) -> int:
    """导出 ``behavior_event`` 到 ``events.jsonl``；返回导出行数。

    ``limit<=0`` 表示默认上限 ``DEFAULT_LIMIT``。只读查询；连接或 schema 异常原样传播。
    """
    dsn = build_dsn(db_url, db_user, db_password)
    row_limit = limit if limit > 0 else DEFAULT_LIMIT
    with get_pg_conn(dsn) as conn:
        cur = conn.cursor()
        cur.execute(EXPORT_QUERY, (row_limit,))
        rows = cur.fetchall()

    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8", newline="\n") as handle:
        for (
            user_id,
            note_id,
            event_type,
            watch_time,
            dwell_time,
            position,
            scene,
            device_id,
            timestamp_ms,
        ) in rows:
            meta: dict[str, object] = {}
            if watch_time is not None:
                meta["watch_time"] = int(watch_time)
            if dwell_time is not None:
                meta["dwell_time"] = float(dwell_time)
            if position is not None:
                meta["position"] = int(position)
            if scene is not None:
                meta["scene"] = str(scene)
            if device_id is not None:
                meta["device_id"] = str(device_id)
            handle.write(
                json.dumps(
                    {
                        "user_id": int(user_id),
                        "note_id": int(note_id),
                        "event_type": str(event_type),
                        "timestamp_ms": int(timestamp_ms),
                        "meta": meta,
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
    return len(rows)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数；各参数语义见 --help 文本，缺省值与 CI 环境对齐。"""
    parser = argparse.ArgumentParser(
        description="导出 behavior_event 为 PIT join 输入 events.jsonl"
    )
    parser.add_argument(
        "--db-url",
        default=None,
        help="PostgreSQL DSN；缺省时用 --db-user/--db-password 或 PG_DSN",
    )
    parser.add_argument(
        "--db-user", default=None, help="数据库用户名（配合缺省 host/dbname）"
    )
    parser.add_argument("--db-password", default=None, help="数据库密码")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="输出 JSONL 路径")
    parser.add_argument(
        "--limit", type=int, default=0, help="最大导出行数（0=默认上限）"
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """CLI 入口：导出行为事件并打印计数；返回 0 供脚本退出码使用。"""
    args = parse_args(argv)
    count = export_behavior_events(
        args.out, args.db_url, args.db_user, args.db_password, args.limit
    )
    print(f"导出 {count:,} 条行为事件到 {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
