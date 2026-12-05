"""对账并修复 Elasticsearch ``notes`` 索引与 PostgreSQL 事实源之间的漂移。

存在理由：索引写入是异步链路（outbox → Kafka → 消费者）。链路中断、消费失败或
进程崩溃都会让 ES 落后于数据库，而 ``reindex_es.py`` 只做全量重写、默认不删陈旧
文档，无法回答「索引现在和数据库差多少」。本脚本给出可判定的差异清单并按需修复：

- missing：数据库里 APPROVED+PUBLIC、索引里没有 → 用数据库快照补写；
- stale：两边都有但关键字段不一致（状态、计数、标题）→ 用数据库快照覆盖；
- orphan：索引里有、数据库里已不可见（驳回/删除/转私密）→ 从索引删除。

默认 dry-run：只打印计划与 JSON 摘要，不写 ES；加 ``--apply`` 才执行修复，
``orphan`` 还需额外 ``--prune`` 才会删除。这样默认行为永远不会误删线上索引。

退出码：0=一致或修复后一致；1=存在未修复差异（dry-run 有差异、或 apply 后仍有
孤儿未处理）；2=执行异常。

本机用法：
    python backend/scripts/reconcile_es.py --es-url http://localhost:9200
    python backend/scripts/reconcile_es.py --apply --prune
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

# 刻意不在模块顶层 import psycopg2/import_common：对账的判定逻辑是纯函数，
# 应在没有数据库驱动的环境（如只跑判定规则用例）下也能导入。
# 驱动缺失只会在真正连库时以清晰错误暴露。

DEFAULT_ES_URL = os.getenv("ES_URL", "http://localhost:9200")
DEFAULT_INDEX = "notes"
DEFAULT_PG_DSN = os.getenv(
    "SPRING_DATASOURCE_URL",
    "postgresql://recsys:recsys123@localhost:5432/recsys",
).replace("jdbc:", "")
# 对账比较的字段：状态与计数由事件回写、标题可被作者编辑，是最容易与索引漂移的列。
# 刻意不比较 createdAt / authorName 等格式敏感字段，避免时区与空值表示差异造成误报。
DEFAULT_COMPARE_FIELDS = ("status", "likeCount", "commentCount", "title")
# ES scroll 批大小：只取 _id，单批可以大一些。
SCROLL_BATCH = 1000
# 翻页上限：正常 scroll 一定会以空屏结束，这里纯粹防止服务端异常时无限循环。
MAX_SCROLL_BATCHES = 10_000

# 期望快照 SQL：与 reindex_es.py 同口径（APPROVED + PUBLIC），保证两边对账基准一致。
EXPECTED_SQL = """
SELECT n.id, n.title, n.content, n.user_id, u.nickname AS author_name,
       n.category_id, n.status, n.created_at,
       array_agg(nt.tag) FILTER (WHERE nt.tag IS NOT NULL) AS tags
FROM note n
LEFT JOIN cc_user u ON n.user_id = u.id
LEFT JOIN note_tag nt ON n.id = nt.note_id
WHERE n.status = 'APPROVED' AND n.visibility = 'PUBLIC'
GROUP BY n.id, u.nickname
"""


@dataclass
class ReconcilePlan:
    """对账结果：三类差异 + 已一致的条数，供打印与退出码判定。"""

    missing: list[int] = field(default_factory=list)
    stale: list[int] = field(default_factory=list)
    orphan: list[int] = field(default_factory=list)
    in_sync: int = 0

    @property
    def has_drift(self) -> bool:
        """是否存在任何差异（含孤儿）；用于 dry-run 的退出码。"""
        return bool(self.missing or self.stale or self.orphan)

    def to_dict(self) -> dict[str, Any]:
        """转成可 JSON 序列化的摘要；列表排序保证输出稳定便于比对。"""
        return {
            "missing": sorted(self.missing),
            "stale": sorted(self.stale),
            "orphan": sorted(self.orphan),
            "inSync": self.in_sync,
        }


def normalize_value(value: Any) -> Any:
    """把两侧同义表示归一到可比较形式，避免格式差异被误判成漂移。

    - null 与空串统一为 ""（ES 缺字段时为 None，数据库为空列为 None 或 ""）；
    - 列表（tags）排序后比较，元素统一成字符串（ES keyword 数组与 PG text[] 顺序无关语义）；
    - 布尔与整数保持原值，交由调用方按字段语义比较。
    """
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return sorted(str(item) for item in value if item is not None)
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    return str(value)


def plan_reconcile(
    expected: dict[int, dict[str, Any]],
    indexed: dict[int, dict[str, Any]],
    compare_fields: Sequence[str] = DEFAULT_COMPARE_FIELDS,
) -> ReconcilePlan:
    """对比「数据库期望快照」与「索引现有文档」，产出差异计划。

    ``expected`` 的值为待写入索引的 _source（至少包含 compare_fields）；
    ``indexed`` 的值为索引现有 _source。判定规则：

    - 只在 expected 出现 → missing（索引落后，需补写）；
    - 只在 indexed 出现 → orphan（源端已不可见，需删除）；
    - 两边都有但任一 compare_fields 归一后不等 → stale（需覆盖）；
    - 其余计入 in_sync。

    纯函数、不触网，差异语义全部在此收敛，便于用例覆盖。
    """
    plan = ReconcilePlan()
    for note_id, source in expected.items():
        current = indexed.get(note_id)
        if current is None:
            plan.missing.append(note_id)
            continue
        drifted = any(
            normalize_value(source.get(name)) != normalize_value(current.get(name))
            for name in compare_fields
        )
        if drifted:
            plan.stale.append(note_id)
        else:
            plan.in_sync += 1
    for note_id in indexed:
        if note_id not in expected:
            plan.orphan.append(note_id)
    return plan


def row_to_source(row: dict[str, Any]) -> dict[str, Any]:
    """把数据库行转成索引 _source，字段名与 reindex_es.py 的 MAPPING 保持一致。

    ``row`` 是 psycopg2 RealDictCursor 的一行（键为 SQL 列名）。数值列统一转 int，
    空值转空串/None，保证与 ES 读回的 JSON 可比。
    """
    note_id = int(row["id"])
    category_id = row.get("category_id")
    created_at = row.get("created_at")
    return {
        "id": note_id,
        "title": str(row.get("title") or ""),
        "content": str(row.get("content") or ""),
        # user_id 允许为空（历史数据作者被删）；None 保留 None，不伪造 0。
        "userId": int(row["user_id"]) if row.get("user_id") is not None else None,
        "authorName": str(row.get("author_name") or ""),
        "categoryId": int(category_id) if category_id is not None else None,
        "tags": [str(tag) for tag in (row.get("tags") or [])],
        "status": str(row.get("status") or ""),
        # 计数由 Redis/行为事件回写，对账时先按 0 兜底，真实值在下一轮被识别为 stale。
        "likeCount": 0,
        "commentCount": 0,
        "createdAt": created_at.isoformat() if hasattr(created_at, "isoformat") else created_at,
    }


def load_expected(pg_dsn: str) -> dict[int, dict[str, Any]]:
    """从 PostgreSQL 读取全部应可见笔记的期望快照，键为 noteId。"""
    import psycopg2.extras

    from import_common import get_pg_conn

    with get_pg_conn(pg_dsn) as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(EXPECTED_SQL)
            rows = cur.fetchall()
    return {int(row["id"]): row_to_source(dict(row)) for row in rows}


def attach_redis_counts(
    expected: dict[int, dict[str, Any]], redis_url: str | None
) -> None:
    """用 Redis 的实时统计覆盖期望快照里的计数，使对账口径与读路径一致。

    读路径的 likeCount 来自 Redis（``note:{id}:stats``），若对账用 0 作期望值，
    会把每条有互动的笔记都误判成 stale 并反复重写。``redis_url`` 为空时跳过
    （离线对账只校验状态与标题，计数字段仍按 0 比较）。
    """
    if not redis_url:
        return
    from import_common import get_redis_conn

    try:
        with get_redis_conn(redis_url) as client:
            pipe = client.pipeline(transaction=False)
            for note_id in expected:
                pipe.hgetall(f"note:{note_id}:stats")
            stats_list = pipe.execute()
    except Exception as exc:  # noqa: BLE001 - Redis 不可用时降级为无计数对账
        print(f"  Redis 统计读取失败，计数按 0 对账: {exc}", file=sys.stderr)
        return
    for note_id, stats in zip(expected, stats_list):
        if not stats:
            continue
        expected[note_id]["likeCount"] = int(stats.get("like_count", 0) or 0)
        expected[note_id]["commentCount"] = int(stats.get("comment_count", 0) or 0)


def http_json(
    url: str,
    method: str = "GET",
    body: Any = None,
    timeout: float = 30.0,
) -> tuple[int, Any]:
    """发送 JSON 请求并返回 (状态码, 解析后的 JSON)；非 JSON 响应体返回 None。

    用 urllib 而非 elasticsearch 客户端：脚本目录的 requirements 不含该依赖，
    保持「装了 pandas/psycopg2 就能跑对账」的最小可执行面。
    """
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, _parse_body(raw)
    except urllib.error.HTTPError as exc:
        return exc.code, _parse_body(exc.read())


def _parse_body(raw: bytes) -> Any:
    """尽力解析 JSON；空体或非 JSON 返回 None，由调用方按状态码判定。"""
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None


def load_indexed(
    es_url: str, index: str, transport=http_json
) -> dict[int, dict[str, Any]]:
    """用 scroll 拉取索引全部文档的 _id 与 _source，键为 noteId。

    用 _id 即 noteId（写侧固定文档 ID），因此不需要额外查询字段。
    """
    status, payload = transport(f"{es_url}/{index}/_search?scroll=1m", method="POST", body={
        "size": SCROLL_BATCH,
        "_source": True,
        "query": {"match_all": {}},
    })
    if status != 200 or not isinstance(payload, dict):
        raise RuntimeError(f"failed to open scroll on {index}: HTTP {status} {payload}")
    scroll_id = payload.get("_scroll_id")
    hits = (payload.get("hits") or {}).get("hits") or []
    indexed: dict[int, dict[str, Any]] = {}
    batches = 0
    while hits:
        batches += 1
        if batches > MAX_SCROLL_BATCHES:
            raise RuntimeError(
                f"scroll exceeded {MAX_SCROLL_BATCHES} batches without terminating"
            )
        for hit in hits:
            note_id = _to_int(hit.get("_id"))
            source = hit.get("_source")
            if note_id is not None and isinstance(source, dict):
                indexed[note_id] = source
        if not scroll_id:
            break
        status, payload = transport(
            f"{es_url}/_search/scroll",
            method="POST",
            body={"scroll": "1m", "scroll_id": scroll_id},
        )
        if status != 200 or not isinstance(payload, dict):
            raise RuntimeError(f"failed to continue scroll: HTTP {status} {payload}")
        scroll_id = payload.get("_scroll_id", scroll_id)
        hits = (payload.get("hits") or {}).get("hits") or []
    if scroll_id:
        # 主动释放滚动上下文，避免 ES 侧保留到超时。
        transport(f"{es_url}/_search/scroll", method="DELETE", body={"scroll_id": [scroll_id]})
    return indexed


def _to_int(value: Any) -> int | None:
    """把 _id 字符串转成整数；非整数 _id（历史脏数据）返回 None 被忽略。"""
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def apply_plan(
    plan: ReconcilePlan,
    expected: dict[int, dict[str, Any]],
    es_url: str,
    index: str,
    prune: bool,
    transport=http_json,
) -> dict[str, int]:
    """执行修复：补写/覆盖 missing+stale，按需删除 orphan。

    返回实际写入与删除的条数。任何 ES 非 2xx 响应都抛错，
    因为静默跳过会让「修复成功」的结论失真。
    """
    written = 0
    deleted = 0
    for note_id in plan.missing + plan.stale:
        status, payload = transport(
            f"{es_url}/{index}/_doc/{note_id}?refresh=true",
            method="PUT",
            body=expected[note_id],
        )
        if status not in (200, 201):
            raise RuntimeError(f"index {note_id} failed: HTTP {status} {payload}")
        written += 1
    if prune:
        for note_id in plan.orphan:
            # 404 视为已达目标（文档本就不存在），与 repository 的幂等删除口径一致。
            status, payload = transport(
                f"{es_url}/{index}/_doc/{note_id}?refresh=true", method="DELETE"
            )
            if status not in (200, 404):
                raise RuntimeError(f"delete {note_id} failed: HTTP {status} {payload}")
            deleted += 1
    return {"written": written, "deleted": deleted}


def summarize(plan: ReconcilePlan, applied: dict[str, int] | None = None) -> dict[str, Any]:
    """组装最终输出：差异计划 + 可选的实际动作计数。"""
    result: dict[str, Any] = {"plan": plan.to_dict()}
    if applied is not None:
        result["applied"] = applied
    result["ok"] = not plan.has_drift
    return result


def main(argv: Iterable[str] | None = None) -> int:
    """CLI 入口：加载两侧快照 → 对账 → 按 flag 修复 → 打印 JSON 摘要。"""
    parser = argparse.ArgumentParser(description="ES notes 索引与 PostgreSQL 对账")
    parser.add_argument("--es-url", default=DEFAULT_ES_URL)
    parser.add_argument("--index", default=DEFAULT_INDEX)
    parser.add_argument("--pg-dsn", default=DEFAULT_PG_DSN)
    parser.add_argument(
        "--redis-url",
        default=os.getenv("SPRING_DATA_REDIS_URL", "redis://localhost:6379/0"),
        help="Redis 连接串，用于读取实时计数；传空串则计数按 0 对账",
    )
    parser.add_argument(
        "--compare-fields",
        default=",".join(DEFAULT_COMPARE_FIELDS),
        help="比较字段，逗号分隔",
    )
    parser.add_argument("--apply", action="store_true", help="真正写 ES（默认只报告）")
    parser.add_argument(
        "--prune",
        action="store_true",
        help="删除源端已不可见的孤儿文档；不加时孤儿只报告不删除",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    compare_fields = tuple(
        name.strip() for name in args.compare_fields.split(",") if name.strip()
    )

    try:
        print(f"[1/3] 读取 PostgreSQL 期望快照: {args.pg_dsn}")
        expected = load_expected(args.pg_dsn)
        attach_redis_counts(expected, args.redis_url)
        print(f"  期望可见笔记: {len(expected):,}")

        print(f"[2/3] 读取 Elasticsearch 现有文档: {args.index}")
        indexed = load_indexed(args.es_url, args.index)
        print(f"  索引现有文档: {len(indexed):,}")

        plan = plan_reconcile(expected, indexed, compare_fields)
        print(
            f"[3/3] 对账结果: missing={len(plan.missing)} "
            f"stale={len(plan.stale)} orphan={len(plan.orphan)} "
            f"inSync={plan.in_sync}"
        )
        applied = None
        if args.apply:
            applied = apply_plan(
                plan, expected, args.es_url, args.index, args.prune
            )
            print(f"  已修复: {applied}")
        elif plan.has_drift:
            print("  dry-run：未写 ES；加 --apply 执行修复，孤儿需再加 --prune")
    except Exception as exc:  # noqa: BLE001 - CLI 边界统一转退出码 2
        print(f"reconcile failed: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(summarize(plan, applied), ensure_ascii=False))
    if not args.apply:
        # dry-run：有差异即退出 1，便于调度器/CI 直接判定并告警。
        return 1 if plan.has_drift else 0
    # apply 后仍存在的差异只剩「未加 --prune 的孤儿」，属于已知未处理项。
    unresolved = len(plan.orphan) if not args.prune else 0
    return 0 if unresolved == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
