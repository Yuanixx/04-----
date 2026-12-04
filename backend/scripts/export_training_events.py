"""把真实曝光与互动导出为 PIT join 输入，并在导出阶段完成曝光归因。

数据来源只有两张事实表：

- ``feed_exposure`` 中 ``source='CLIENT'`` 的行（客户端确认卡片进入可视区）；
- ``behavior_event`` 中的点击/点赞/收藏/评论/分享/停留事件。

归因规则：每条互动按 ``(user_id, note_id)`` 找到**不晚于**它且距今最近的一次真实曝光，
且间隔不超过 ``--attribution-window-seconds``（默认 24 小时）；找不到的互动一律丢弃并
按事件类型计数。丢弃是刻意的：没有曝光前置的互动无法区分「用户喜欢」与「用户本来就看到」，
把它当正样本会高估模型。

输出（目录由 ``--out-dir`` 指定）：

- ``events.jsonl``：PIT join 输入。每次真实曝光一条 ``view`` 事件，每条归因成功的互动
  一条自身类型事件；按 ``(timestamp_ms, 来源, 源行 id)`` 全序排序，同一输入逐字节一致；
- ``notes.jsonl``：物料静态信息（``note_id/created_at_ms/category_id/tags/status``）；
- ``manifest.json``：计数、归因率、按类型分布与两个产物的 sha256。

``PAGE`` 行不进入本脚本：它只证明服务端返回了页面，不能证明用户看见。

运行示例::

    python backend/scripts/export_training_events.py \\
        --db-url postgresql://recsys:recsys123@localhost:5432/recsys \\
        --out-dir .ci/training-events --attribution-window-seconds 86400 \\
        --min-attributed 1
"""

from __future__ import annotations

import argparse
import bisect
import hashlib
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

# 直接执行 ``python backend/scripts/export_training_events.py`` 时补全导入路径；
# 从 ``backend/scripts`` 目录运行时已满足，无副作用。
_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

# 说明：import_common 会拉起 pandas/redis/psycopg2。归因与事件构造是纯函数，
# 为了让它们在只装 pytest 的环境里也能单测，数据库依赖延迟到 load_facts 内导入。

# 产物契约版本：字段语义变化时必须递增，避免下游把新旧文件混读。
SCHEMA_VERSION = "training-events-v1"

# 可归因的互动类型；与 pit_join 的 PIT_EVENT_TYPES 去掉 view 后一致。
ATTRIBUTABLE_EVENT_TYPES = ("click", "like", "collect", "comment", "share", "dwell")

# 默认归因窗口：24 小时。同一次浏览内发生的互动绝大多数在几分钟内。
DEFAULT_ATTRIBUTION_WINDOW_SECONDS = 86_400

# 单表导出上限，防止误连生产库时把内存打满。
DEFAULT_LIMIT = 5_000_000

EXPOSURE_QUERY = """
    SELECT id, user_id, note_id, event_id, session_id, position, experiment, bucket,
           policy_version, (EXTRACT(EPOCH FROM exposed_at) * 1000)::bigint AS exposed_ms
    FROM feed_exposure
    WHERE source = 'CLIENT'
      AND exposed_at >= COALESCE(%s::timestamptz, '-infinity'::timestamptz)
      AND exposed_at <  COALESCE(%s::timestamptz, 'infinity'::timestamptz)
    ORDER BY exposed_at, id
    LIMIT %s
"""

INTERACTION_QUERY = """
    SELECT id, user_id, note_id, event_type, position, dwell_time,
           (EXTRACT(EPOCH FROM timestamp) * 1000)::bigint AS timestamp_ms
    FROM behavior_event
    WHERE event_type = ANY(%s)
      AND timestamp >= COALESCE(%s::timestamptz, '-infinity'::timestamptz)
      AND timestamp <  COALESCE(%s::timestamptz, 'infinity'::timestamptz)
    ORDER BY timestamp, id
    LIMIT %s
"""

NOTES_QUERY = """
    SELECT n.id,
           (EXTRACT(EPOCH FROM n.created_at) * 1000)::bigint AS created_ms,
           n.category_id,
           n.status,
           COALESCE(
               (SELECT array_agg(t.tag ORDER BY t.tag) FROM note_tag t WHERE t.note_id = n.id),
               ARRAY[]::varchar[]
           ) AS tags
    FROM note n
    ORDER BY n.id
"""


# --------------------------------------------------------------------------- #
# 纯函数：归因与事件构造（无 I/O，可单测）
# --------------------------------------------------------------------------- #
def parse_bound(value: str | None) -> datetime | None:
    """解析 ``--since`` / ``--until``：ISO8601 日期或时间，无时区按 UTC 解释。

    Args:
        value: 命令行传入的时间文本；None/空串表示不设边界。

    Returns:
        datetime | None: 带 UTC 时区的时间下界；无边界时返回 None。

    Raises:
        ValueError: 文本不是合法 ISO8601。
    """
    if value is None:
        return None
    text = value.strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ValueError(
            f"无法解析时间 {value!r}：请用 ISO8601，如 2026-12-01 或 2026-12-01T00:00:00+08:00"
        ) from exc
    # 无时区必须显式按 UTC：否则会跟随运行机器的本地时区，导出边界不可复现。
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def attribute_interactions(
    interactions: Sequence[Mapping[str, Any]],
    exposures: Sequence[Mapping[str, Any]],
    window_ms: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """把互动归因到「不晚于它且最近」的真实曝光。

    Args:
        interactions: 互动行，需含 ``user_id/note_id/timestamp_ms/row_id/event_type``。
        exposures: CLIENT 曝光行，需含 ``user_id/note_id/exposed_ms/row_id/event_id``。
        window_ms: 归因窗口（毫秒），边界含等号。

    Returns:
        (attributed, stats)。``attributed`` 每项为
        ``{interaction, exposure_event_id, exposure_session, exposure_position, lag_ms}``；
        ``stats`` 含总数、成功数、丢弃数以及按类型的两个分布。

    Raises:
        ValueError: 窗口为负数。
    """
    if window_ms < 0:
        raise ValueError("归因窗口不能为负")

    # 按 (user, note) 建倒排：同一对可能有多条真实曝光，取最近一条。
    by_pair: dict[tuple[int, int], list[Mapping[str, Any]]] = {}
    for exposure in exposures:
        pair = (int(exposure["user_id"]), int(exposure["note_id"]))
        by_pair.setdefault(pair, []).append(exposure)
    for bucket in by_pair.values():
        bucket.sort(key=lambda row: (int(row["exposed_ms"]), int(row["row_id"])))
    times = {
        pair: [int(row["exposed_ms"]) for row in bucket]
        for pair, bucket in by_pair.items()
    }

    attributed: list[dict[str, Any]] = []
    dropped_by_type: Counter[str] = Counter()
    attributed_by_type: Counter[str] = Counter()
    for interaction in interactions:
        event_type = str(interaction["event_type"]).strip().lower()
        pair = (int(interaction["user_id"]), int(interaction["note_id"]))
        bucket = by_pair.get(pair)
        timestamp_ms = int(interaction["timestamp_ms"])
        if bucket:
            # bisect_right 取「严格小于等于该时刻」的最后一条曝光。
            cut = bisect.bisect_right(times[pair], timestamp_ms) - 1
            if cut >= 0:
                exposure = bucket[cut]
                lag_ms = timestamp_ms - int(exposure["exposed_ms"])
                if lag_ms <= window_ms:
                    attributed.append(
                        {
                            "interaction": interaction,
                            "exposure_event_id": exposure["event_id"],
                            "exposure_session": exposure["session_id"],
                            "exposure_position": int(exposure["position"]),
                            "lag_ms": lag_ms,
                        }
                    )
                    attributed_by_type[event_type] += 1
                    continue
        dropped_by_type[event_type] += 1

    stats: dict[str, Any] = {
        "total": len(interactions),
        "attributed": len(attributed),
        "dropped": len(interactions) - len(attributed),
        "attributed_by_type": dict(sorted(attributed_by_type.items())),
        "dropped_by_type": dict(sorted(dropped_by_type.items())),
    }
    return attributed, stats


def build_training_events(
    exposures: Sequence[Mapping[str, Any]],
    attributed: Sequence[Mapping[str, Any]],
) -> list[dict[str, Any]]:
    """把曝光与已归因互动合并成 PIT join 事件序列。

    排序键是 ``(timestamp_ms, 来源序号, 源行 id)`` 的全序：同毫秒内 ``view`` 排在互动之前，
    且源行 id 消除同毫秒同类事件的顺序不确定，保证同一输入逐字节一致。
    """
    staged: list[tuple[tuple[int, int, int], dict[str, Any]]] = []
    for exposure in exposures:
        staged.append(
            (
                (int(exposure["exposed_ms"]), 0, int(exposure["row_id"])),
                {
                    "user_id": int(exposure["user_id"]),
                    "note_id": int(exposure["note_id"]),
                    "event_type": "view",
                    "timestamp_ms": int(exposure["exposed_ms"]),
                    "meta": {
                        "source": "exposure",
                        "event_id": exposure["event_id"],
                        "session_id": exposure["session_id"],
                        "position": int(exposure["position"]),
                        "experiment": exposure["experiment"],
                        "bucket": exposure["bucket"],
                        # 策略号用于按「召回空间|排序策略」分组做 A/B 与反事实评估。
                        "policy_version": exposure.get("policy_version", ""),
                    },
                },
            )
        )
    for item in attributed:
        interaction = item["interaction"]
        meta: dict[str, Any] = {
            "source": "interaction",
            "attribution": {
                "event_id": item["exposure_event_id"],
                "session_id": item["exposure_session"],
                "exposure_position": item["exposure_position"],
                "lag_ms": item["lag_ms"],
            },
        }
        if interaction.get("position") is not None:
            meta["position"] = int(interaction["position"])
        # pit_join 读取 meta.dwell_time 判定 dwell 正样本，必须留在顶层。
        if interaction.get("dwell_time") is not None:
            meta["dwell_time"] = int(interaction["dwell_time"])
        staged.append(
            (
                (int(interaction["timestamp_ms"]), 1, int(interaction["row_id"])),
                {
                    "user_id": int(interaction["user_id"]),
                    "note_id": int(interaction["note_id"]),
                    "event_type": str(interaction["event_type"]).strip().lower(),
                    "timestamp_ms": int(interaction["timestamp_ms"]),
                    "meta": meta,
                },
            )
        )
    staged.sort(key=lambda entry: entry[0])
    return [event for _, event in staged]


def build_manifest(
    *,
    attribution_window_seconds: int,
    exposure_count: int,
    exposures_by_policy: Mapping[str, int],
    interaction_stats: Mapping[str, Any],
    events_count: int,
    notes_count: int,
    events_sha256: str,
    notes_sha256: str,
) -> dict[str, Any]:
    """组装产物清单；所有计数可交叉核对，且不写时钟，保证可复现。"""
    total = int(interaction_stats["total"])
    attributed = int(interaction_stats["attributed"])
    return {
        "schema": SCHEMA_VERSION,
        "attribution_window_seconds": attribution_window_seconds,
        "exposures": exposure_count,
        # 按策略号分桶的曝光数：离线按策略对比 A/B 时先看这份分布，
        # 空串表示会话已过期或历史行，不能参与策略对比。
        "exposures_by_policy": dict(sorted(exposures_by_policy.items())),
        "interactions": {
            "total": total,
            "attributed": attributed,
            "dropped": int(interaction_stats["dropped"]),
            "attribution_rate": round(attributed / total, 6) if total else 0.0,
            "attributed_by_type": interaction_stats["attributed_by_type"],
            "dropped_by_type": interaction_stats["dropped_by_type"],
        },
        "events": events_count,
        "notes": notes_count,
        "outputs": {
            "events_sha256": events_sha256,
            "notes_sha256": notes_sha256,
        },
    }


# --------------------------------------------------------------------------- #
# 数据库读取与写出
# --------------------------------------------------------------------------- #
def load_client_exposures(
    cur: Any, since: datetime | None, until: datetime | None, limit: int
) -> list[dict[str, Any]]:
    """读取 CLIENT 曝光；``since/until`` 为 None 时表示不设边界。"""
    cur.execute(EXPOSURE_QUERY, (since, until, limit))
    return [
        {
            "row_id": int(row[0]),
            "user_id": int(row[1]),
            "note_id": int(row[2]),
            "event_id": str(row[3]),
            "session_id": str(row[4]),
            "position": int(row[5]),
            "experiment": str(row[6] or ""),
            "bucket": str(row[7] or "control"),
            "policy_version": str(row[8] or ""),
            "exposed_ms": int(row[9]),
        }
        for row in cur.fetchall()
    ]


def load_interactions(
    cur: Any, since: datetime | None, until: datetime | None, limit: int
) -> list[dict[str, Any]]:
    """读取可归因互动；只取 ``ATTRIBUTABLE_EVENT_TYPES`` 内的类型。"""
    cur.execute(
        INTERACTION_QUERY,
        (list(ATTRIBUTABLE_EVENT_TYPES), since, until, limit),
    )
    return [
        {
            "row_id": int(row[0]),
            "user_id": int(row[1]),
            "note_id": int(row[2]),
            "event_type": str(row[3]).strip().lower(),
            "position": None if row[4] is None else int(row[4]),
            "dwell_time": None if row[5] is None else int(row[5]),
            "timestamp_ms": int(row[6]),
        }
        for row in cur.fetchall()
    ]


def load_notes(cur: Any) -> list[dict[str, Any]]:
    """读取物料静态信息，供 pit_join 构造类目/标签/新鲜度特征。"""
    cur.execute(NOTES_QUERY)
    return [
        {
            "note_id": int(row[0]),
            "created_at_ms": None if row[1] is None else int(row[1]),
            "category_id": None if row[2] is None else int(row[2]),
            "status": str(row[3] or ""),
            "tags": [str(tag) for tag in (row[4] or [])],
        }
        for row in cur.fetchall()
    ]


def write_jsonl(rows: Sequence[Mapping[str, Any]], path: Path | str) -> str:
    """按固定键序写 JSONL 并返回内容 sha256；同输入字节确定。"""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with out.open("w", encoding="utf-8", newline="\n") as handle:
        for row in rows:
            line = json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n"
            handle.write(line)
            digest.update(line.encode("utf-8"))
    return digest.hexdigest()


def load_facts(
    dsn: str, since: datetime | None, until: datetime | None, limit: int
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """一次读出曝光/互动/物料三份事实；连接在函数内建立并在退出时关闭。

    Returns:
        (exposures, interactions, notes)，字段形状分别与三个 load_* 函数一致。
    """
    from import_common import get_pg_conn  # 延迟导入：见文件头关于依赖的说明

    with get_pg_conn(dsn) as conn:
        cur = conn.cursor()
        return (
            load_client_exposures(cur, since, until, limit),
            load_interactions(cur, since, until, limit),
            load_notes(cur),
        )


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def build_dsn(
    db_url: str | None = None, db_user: str | None = None, db_password: str | None = None
) -> str:
    """按优先级拼连接串：显式 url > user/password > PG_DSN。"""
    if db_url:
        return db_url
    user = db_user or os.getenv("PG_USER", "")
    password = db_password if db_password is not None else os.getenv("PG_PASSWORD", "")
    if user:
        credential = f"{user}:{password}" if password else user
        return f"postgresql://{credential}@localhost:5432/recsys"
    from import_common import DEFAULT_PG_DSN

    return os.getenv("PG_DSN", DEFAULT_PG_DSN)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数；语义见 ``--help``。"""
    parser = argparse.ArgumentParser(
        description="导出 CLIENT 曝光与归因互动为 PIT join 输入"
    )
    parser.add_argument("--db-url", default=None, help="PostgreSQL DSN")
    parser.add_argument("--db-user", default=None, help="数据库用户名")
    parser.add_argument("--db-password", default=None, help="数据库密码")
    parser.add_argument(
        "--out-dir", type=Path, default=Path(".ci/training-events"), help="产物目录"
    )
    parser.add_argument("--since", default=None, help="起始时间（ISO8601，含）")
    parser.add_argument("--until", default=None, help="结束时间（ISO8601，不含）")
    parser.add_argument(
        "--attribution-window-seconds",
        type=int,
        default=DEFAULT_ATTRIBUTION_WINDOW_SECONDS,
        help="曝光到互动的最长归因间隔（秒），默认 86400",
    )
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="单表导出上限")
    parser.add_argument(
        "--min-attributed",
        type=int,
        default=0,
        help="归因成功数下限；低于该值返回非零退出码",
    )
    parser.add_argument(
        "--allow-empty",
        action="store_true",
        help="允许没有任何 CLIENT 曝光（默认视为失败）",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：读取事实表 → 归因 → 写 events/notes/manifest → 执行门禁。"""
    args = parse_args(argv)
    if args.attribution_window_seconds < 0:
        print("--attribution-window-seconds 不能为负", file=sys.stderr)
        return 2
    since = parse_bound(args.since)
    until = parse_bound(args.until)
    if since is not None and until is not None and since >= until:
        print("--since 必须早于 --until", file=sys.stderr)
        return 2

    dsn = build_dsn(args.db_url, args.db_user, args.db_password)
    exposures, interactions, notes = load_facts(dsn, since, until, args.limit)

    if not exposures and not args.allow_empty:
        print(
            "没有任何 source='CLIENT' 的真实曝光：先让客户端上报可视曝光，再导出训练事件",
            file=sys.stderr,
        )
        return 1

    attributed, stats = attribute_interactions(
        interactions, exposures, args.attribution_window_seconds * 1000
    )
    events = build_training_events(exposures, attributed)
    exposures_by_policy: dict[str, int] = {}
    for exposure_row in exposures:
        policy = str(exposure_row.get("policy_version") or "")
        exposures_by_policy[policy] = exposures_by_policy.get(policy, 0) + 1
    out_dir = Path(args.out_dir)
    events_sha = write_jsonl(events, out_dir / "events.jsonl")
    notes_sha = write_jsonl(notes, out_dir / "notes.jsonl")
    manifest = build_manifest(
        attribution_window_seconds=args.attribution_window_seconds,
        exposure_count=len(exposures),
        exposures_by_policy=exposures_by_policy,
        interaction_stats=stats,
        events_count=len(events),
        notes_count=len(notes),
        events_sha256=events_sha,
        notes_sha256=notes_sha,
    )
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(
        "导出训练事件: "
        + json.dumps(
            {
                "exposures": len(exposures),
                "events": len(events),
                "attributed": stats["attributed"],
                "dropped": stats["dropped"],
                "policies": sorted(exposures_by_policy),
                "out_dir": str(out_dir),
            },
            ensure_ascii=False,
        )
    )
    if stats["attributed"] < args.min_attributed:
        print(
            f"归因成功数 {stats['attributed']} 低于下限 {args.min_attributed}",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
