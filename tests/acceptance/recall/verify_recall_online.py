#!/usr/bin/env python3
"""向量召回全栈验收：把「训练产物 → pgvector 空间 → 在线 Feed」这条链路变成可重复断言。

两个阶段：

``seed``
    通过真实注册接口创建冒烟用户，再按 fixture 的 ID 播种用户与笔记，
    保证训练样本与数据库主键一一对应。必须在训练/导出之前执行。

``verify``
    登录同一账号，断言向量空间完整性（行数/维度/覆盖率），再走真实
    ``POST /feed/session`` + ``GET /feed``，要求 ``channelCounts.vector > 0``；
    最后用与后端仓储完全同形的 ANN SQL 验证「下架内容不会被向量近邻召回」。

为什么不用单元测试替代：单测只能证明代码路径被调用，证明不了「训练出的向量真的落库、
在线查询真的读到了它」。这个脚本跑在 CI 的真实 PostgreSQL + pgvector + 后端上。

运行示例::

    python tests/acceptance/recall/verify_recall_online.py --phase seed \\
        --fixture-dir .ci/fixture --dsn "$DATABASE_URL" \\
        --api-base-url http://127.0.0.1:8082
    python tests/acceptance/recall/verify_recall_online.py --phase verify \\
        --dsn "$DATABASE_URL" --api-base-url http://127.0.0.1:8082
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

import numpy as np

DEFAULT_EMAIL = "recall-smoke@example.com"
DEFAULT_PASSWORD = "recall-smoke-pass-123"
DEFAULT_MODEL_NAME = "two-tower-v1"
DEFAULT_MODEL_VERSION = "1"
DEFAULT_MIN_COVERAGE = 0.95
DEFAULT_EXPECTED_USER_ID = 1
EMBEDDING_DIM = 128


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
def unwrap_envelope(body: Any) -> Any:
    """去掉后端统一响应包裹 ``{code,message,data,timestamp}``。

    业务接口（注册/登录/Feed）都走全局响应包裹，直接读顶层字段会拿不到 userId 这类业务键；
    错误响应没有 data 键，原样返回，便于在断言信息里看到 code/message。
    """
    if isinstance(body, dict) and "data" in body and "code" in body:
        return body["data"]
    return body


def request_json(
    method: str,
    url: str,
    *,
    payload: Any = None,
    token: str | None = None,
    timeout: float = 30.0,
) -> tuple[int, Any]:
    """发一次 JSON 请求，返回 (状态码, 解包后的响应体)；非 2xx 也返回而不是抛错。"""
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"content-type": "application/json"}
    if token is not None:
        headers["authorization"] = "Bearer " + token
    request = urllib.request.Request(
        url, data=data, headers=headers, method=method.upper()
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8")
            return response.status, unwrap_envelope(
                json.loads(body) if body else None
            )
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        try:
            return error.code, unwrap_envelope(json.loads(body) if body else None)
        except json.JSONDecodeError:
            return error.code, body


def wait_for_backend(api_base_url: str, timeout_seconds: float) -> None:
    """轮询一个公开且无必填参数的端点，避免把「服务还没起来」误判成链路错误。

    刻意不用 /actuator/health（可能把未启动的 Kafka 计入健康状态），也不用
    /api/v1/notes（其 userId 为必填，缺参会稳定返回 400，无法区分“服务已起”与“路由报错”）。
    """
    deadline = time.time() + timeout_seconds
    last_error = ""
    while time.time() < deadline:
        try:
            status, _ = request_json(
                "GET", api_base_url + "/api/v1/search/hot", timeout=5.0
            )
            if status == 200:
                return
            last_error = f"HTTP {status}"
        except OSError as error:  # 连接拒绝/超时
            last_error = str(error)
        time.sleep(2)
    raise RuntimeError(f"后端在 {timeout_seconds}s 内未就绪: {last_error}")


# --------------------------------------------------------------------------- #
# 数据库
# --------------------------------------------------------------------------- #
def connect(dsn: str):
    """延迟导入 psycopg2：纯参数校验路径不需要数据库驱动也能被 lint/import。"""
    import psycopg2

    return psycopg2.connect(dsn)


def load_fixture(fixture_dir: Path) -> tuple[list[dict[str, Any]], int]:
    """读取 fixture 的笔记、用户数与参与交互的笔记 ID 集合。

    只播种「在交互表里出现过」的笔记：没有交互的笔记不会进入训练词表，也不会导出向量，
    把它们算进期望行数只会制造一条永远失败的断言。
    """
    notes_path = fixture_dir / "notes.jsonl"
    users_path = fixture_dir / "users.jsonl"
    interactions_path = fixture_dir / "interactions.csv"
    for path in (notes_path, users_path, interactions_path):
        if not path.is_file():
            raise ValueError(f"缺少 fixture 文件 {path}")
    notes = [
        json.loads(line)
        for line in notes_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    users = [
        json.loads(line)
        for line in users_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if not notes or not users:
        raise ValueError("fixture 笔记或用户为空")

    interacted: set[int] = set()
    author_by_note: dict[int, int] = {}
    header: list[str] | None = None
    for line in interactions_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        fields = line.split(",")
        if header is None:
            header = fields
            continue
        row = dict(zip(header, fields))
        raw = row.get("note_id", "")
        if not raw.strip().isdigit():
            continue
        note_id = int(raw)
        interacted.add(note_id)
        author = row.get("author_id", "").strip()
        if author.isdigit():
            author_by_note[note_id] = int(author)
    if not interacted:
        raise ValueError("interactions.csv 里没有可用的 note_id")

    # notes.jsonl 只保存 note_id/created_at_ms/category_id/tags/status，
    # 作者必须从 interactions.csv 反查；否则所有笔记都落在同一作者身上，
    # 会被重排的作者上限（默认 2）截断成两三条，制造假的“召回不足”。
    selected: list[dict[str, Any]] = []
    for row in notes:
        note_id = int(row["note_id"])
        if note_id not in interacted:
            continue
        created_ms = row.get("created_at_ms")
        created_at = (
            datetime.fromtimestamp(int(created_ms) / 1000.0, tz=timezone.utc)
            if created_ms is not None
            else None
        )
        tags = [str(tag) for tag in row.get("tags") or []]
        selected.append(
            {
                **row,
                "author_id": author_by_note.get(note_id, DEFAULT_EXPECTED_USER_ID),
                "created_at": created_at,
                "content": " ".join(tags),
            }
        )
    return selected, len(users)


def seed_database(dsn: str, fixture_dir: Path, smoke_user_id: int) -> dict[str, int]:
    """按 fixture 主键播种用户与笔记。

    Args:
        dsn: PostgreSQL 连接串。
        fixture_dir: fixture 目录。
        smoke_user_id: 已通过注册接口创建的冒烟用户 ID，必须等于 fixture 的第一个用户。

    Returns:
        dict: 播种规模 ``{"users": n, "notes": m}``。

    Raises:
        ValueError: 冒烟用户 ID 与 fixture 用户 ID 不一致（会导致 user_embedding 对不上号）。
    """
    notes, user_count = load_fixture(fixture_dir)
    note_ids = sorted(int(row["note_id"]) for row in notes)
    if len(set(note_ids)) != len(note_ids):
        raise ValueError("fixture notes.jsonl 存在重复 note_id")
    if note_ids and note_ids[0] <= 0:
        raise ValueError(f"fixture 笔记 ID 必须为正整数，实际 {note_ids[:3]}")
    if smoke_user_id != DEFAULT_EXPECTED_USER_ID:
        raise ValueError(
            f"冒烟用户 ID={smoke_user_id}，但 fixture 用户从 {DEFAULT_EXPECTED_USER_ID} 开始；"
            "必须在空库上先注册冒烟用户再播种"
        )

    connection = connect(dsn)
    try:
        with connection, connection.cursor() as cursor:
            # 2..N 只用于训练样本的 user_id 外键，不参与登录，口令用不可登录的占位串。
            for user_id in range(2, user_count + 1):
                cursor.execute(
                    """
                    INSERT INTO cc_user (id, nickname, email, password, role, status)
                    VALUES (%s, %s, %s, %s, 'USER', 'ACTIVE')
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (user_id, f"CI 用户{user_id}", f"recall-ci-{user_id}@example.com", "x"),
                )
            # 与 note 序列同理：显式 ID 插入不推进 cc_user 的 BIGSERIAL 序列，
            # 不对齐会让播种后通过接口注册的新用户撞主键（表现为 23505）。
            cursor.execute(
                "SELECT setval(pg_get_serial_sequence('cc_user','id'), %s)",
                (user_count,),
            )
            for row in notes:
                # fixture 的 category_id 是 "cat-05" 这类字符串，note.category_id 是 INT。
                digits = "".join(
                    ch for ch in str(row.get("category_id", "")) if ch.isdigit()
                )
                category_id = int(digits) if digits else 1
                cursor.execute(
                    """
                    INSERT INTO note (id, user_id, title, content, status, visibility,
                                      category_id, created_at, updated_at)
                    VALUES (%s, %s, %s, %s, 'APPROVED', 'PUBLIC', %s,
                            COALESCE(%s, NOW()), COALESCE(%s, NOW()))
                    ON CONFLICT (id) DO UPDATE
                        SET title = EXCLUDED.title,
                            content = EXCLUDED.content,
                            status = 'APPROVED',
                            visibility = 'PUBLIC'
                    """,
                    (
                        int(row["note_id"]),
                        int(row.get("author_id", DEFAULT_EXPECTED_USER_ID)),
                        str(row.get("title", f"CI 笔记 {row['note_id']}"))[:200],
                        str(row.get("content", "")),
                        category_id,
                        row.get("created_at"),
                        row.get("created_at"),
                    ),
                )
            # 冒烟用户先给一条点赞：即使训练词表里没有它，向量通道也能走“种子近邻”路径，
            # 从而把「在线真的读到了这个空间」验证清楚，而不是被用户向量缺失挡住。
            first_note_id = min(int(row["note_id"]) for row in notes)
            cursor.execute(
                """
                INSERT INTO user_like (user_id, note_id, created_at)
                VALUES (%s, %s, NOW())
                ON CONFLICT (user_id, note_id) DO NOTHING
                """,
                (smoke_user_id, first_note_id),
            )
            # 显式 ID 插入不会推进 BIGSERIAL 序列，必须手工对齐，避免后续接口插入主键冲突。
            cursor.execute(
                "SELECT setval(pg_get_serial_sequence('note','id'), %s)",
                (max(note_ids),),
            )
    finally:
        connection.close()
    return {"users": user_count, "notes": len(notes)}


def assert_space_integrity(
    dsn: str,
    *,
    model_name: str,
    model_version: str,
    user_id: int,
    expected_notes: int,
    min_coverage: float,
    min_indexed_ratio: float = 0.9,
) -> dict[str, Any]:
    """断言 pgvector 空间与训练契约一致：身份、行数、维度、非零覆盖率。

    覆盖率在应用侧用 numpy 计算而不是依赖 pgvector 的向量函数：余弦距离对零向量
    没有定义，用 SQL 判空会得到 NaN 而不是稳定的布尔结果。

    ``min_indexed_ratio`` 允许少量笔记缺席：只出现在验证时间窗里的笔记不会进入
    训练词表，因此不可能有向量；这是切分口径的结果，不是链路故障。
    """
    minimum_rows = max(1, int(expected_notes * min_indexed_ratio))
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT note_id, embedding::text
                FROM note_embedding
                WHERE model_name = %s AND model_version = %s
                ORDER BY note_id
                """,
                (model_name, model_version),
            )
            rows = cursor.fetchall()

            if len(rows) < minimum_rows:
                raise AssertionError(
                    f"note_embedding 行数 {len(rows)} 低于期望下限 {minimum_rows}"
                    f"（库内笔记 {expected_notes}，比例门禁 {min_indexed_ratio}）"
                )
            vectors = np.array(
                [
                    [float(value) for value in str(text).strip("[]").split(",")]
                    for _, text in rows
                ],
                dtype=np.float32,
            )
            if vectors.ndim != 2 or vectors.shape[1] != EMBEDDING_DIM:
                raise AssertionError(
                    f"note_embedding 维度 {vectors.shape} 违反 (*, {EMBEDDING_DIM}) 契约"
                )
            if not np.all(np.isfinite(vectors)):
                raise AssertionError("note_embedding 含 NaN/Infinity 向量")

            coverage = float(np.any(vectors != 0.0, axis=1).sum()) / float(len(rows))
            if coverage < min_coverage:
                raise AssertionError(
                    f"非零向量覆盖率 {coverage:.4f} 低于门禁 {min_coverage:.4f}"
                )

            cursor.execute(
                """
                SELECT COUNT(*) FROM user_embedding
                WHERE model_name = %s AND model_version = %s
                """,
                (model_name, model_version),
            )
            space_users = int(cursor.fetchone()[0])
            if space_users < 1:
                raise AssertionError(
                    f"空间 {model_name}@{model_version} 没有任何用户向量，导出只写了笔记侧"
                )

            cursor.execute(
                """
                SELECT COUNT(*) FROM user_embedding
                WHERE user_id = %s AND model_name = %s AND model_version = %s
                """,
                (user_id, model_name, model_version),
            )
            user_rows = int(cursor.fetchone()[0])
            if user_rows == 0:
                # 训练词表只包含训练段出现过的用户；冒烟用户缺席时允许走种子近邻，
                # 但必须真的存在一条“空间内正反馈”，否则向量通道必然贡献 0 条。
                cursor.execute(
                    """
                    SELECT COUNT(*)
                    FROM user_like ul
                    JOIN note_embedding ne ON ne.note_id = ul.note_id
                    WHERE ul.user_id = %s
                      AND ne.model_name = %s AND ne.model_version = %s
                    """,
                    (user_id, model_name, model_version),
                )
                seeds = int(cursor.fetchone()[0])
                if seeds == 0:
                    raise AssertionError(
                        f"用户 {user_id} 既没有 {model_name}@{model_version} 的用户向量，"
                        "也没有该空间内的正反馈种子，向量通道不可能产出候选"
                    )
    finally:
        connection.close()
    return {
        "notes": len(rows),
        "coverage": round(coverage, 6),
        "space_users": space_users,
        "user_vectors": user_rows,
    }


def assert_ann_respects_visibility(
    dsn: str,
    *,
    model_name: str,
    model_version: str,
) -> int:
    """用与后端仓储同形的 ANN SQL 验证下架内容不会被召回。

    以一条空间内笔记向量作为查询点（item-to-item，与 `nearestNotesByUserSeed` 同形），
    因此不依赖冒烟用户是否有用户向量：无论走用户向量还是种子近邻，可见性过滤都必须生效。
    步骤：挑一条已索引笔记置为 REJECTED → 跑 ANN 查询 → 断言不在结果里 → 恢复。
    """
    connection = connect(dsn)
    try:
        with connection, connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT note_id FROM note_embedding
                WHERE model_name = %s AND model_version = %s
                ORDER BY note_id LIMIT 2
                """,
                (model_name, model_version),
            )
            picked = [int(record[0]) for record in cursor.fetchall()]
            if len(picked) < 2:
                raise AssertionError("空间内可用笔记不足 2 条，无法验证可见性过滤")
            hidden_note_id, seed_note_id = picked[0], picked[1]

            cursor.execute(
                "UPDATE note SET status = 'REJECTED' WHERE id = %s", (hidden_note_id,)
            )
            ann_sql = """
                SELECT ne.note_id, 1 - (ne.embedding <=>
                    (SELECT embedding FROM note_embedding
                     WHERE note_id = %s AND model_name = %s AND model_version = %s)
                ) AS similarity
                FROM note_embedding ne
                JOIN note n ON n.id = ne.note_id
                WHERE ne.model_name = %s AND ne.model_version = %s
                  AND ne.note_id <> %s
                  AND n.status = 'APPROVED' AND n.visibility = 'PUBLIC'
                ORDER BY ne.embedding <=>
                    (SELECT embedding FROM note_embedding
                     WHERE note_id = %s AND model_name = %s AND model_version = %s),
                    ne.note_id
                LIMIT 20
            """
            cursor.execute(
                ann_sql,
                (
                    seed_note_id,
                    model_name,
                    model_version,
                    model_name,
                    model_version,
                    seed_note_id,
                    seed_note_id,
                    model_name,
                    model_version,
                ),
            )
            matched = [int(record[0]) for record in cursor.fetchall()]
            if not matched:
                raise AssertionError("ANN 查询没有返回任何候选，向量空间不可用")
            if hidden_note_id in matched:
                raise AssertionError(
                    f"下架笔记 {hidden_note_id} 仍被 ANN 召回，可见性过滤失效"
                )

            cursor.execute(
                "UPDATE note SET status = 'APPROVED' WHERE id = %s", (hidden_note_id,)
            )
    finally:
        connection.close()
    return hidden_note_id


# --------------------------------------------------------------------------- #
# 在线 Feed
# --------------------------------------------------------------------------- #
def login(api_base_url: str, email: str, password: str) -> tuple[int, str]:
    """登录冒烟账号，返回 (userId, accessToken)。

    登录端点的 HTTP 状态是 201（控制器显式声明 CREATED），因此这里同时接受 200/201；
    只认 200 会把成功响应当成失败。
    """
    status, body = request_json(
        "POST",
        api_base_url + "/api/v1/auth/login",
        payload={"email": email, "password": password},
    )
    if status not in (200, 201) or not isinstance(body, dict):
        raise AssertionError(f"登录失败: HTTP {status} {body}")
    token = body.get("accessToken")
    user_id = body.get("userId")
    if not isinstance(token, str) or not token:
        raise AssertionError(f"登录响应缺少 accessToken: {body}")
    if not isinstance(user_id, int):
        raise AssertionError(f"登录响应缺少 userId: {body}")
    return user_id, token


def assert_feed_uses_vector_channel(
    api_base_url: str,
    token: str,
    *,
    page_size: int = 10,
) -> dict[str, Any]:
    """走真实 Feed 端点，断言向量通道确实贡献了候选。"""
    status, session = request_json(
        "POST", api_base_url + "/api/v1/feed/session", payload={}, token=token
    )
    if status not in (200, 201) or not isinstance(session, dict):
        raise AssertionError(f"创建 Feed 会话失败: HTTP {status} {session}")
    session_id = session.get("sessionId")
    if not isinstance(session_id, str) or not session_id:
        raise AssertionError(f"会话响应缺少 sessionId: {session}")

    status, feed = request_json(
        "GET",
        f"{api_base_url}/api/v1/feed?sessionId={session_id}&pageSize={page_size}",
        token=token,
        timeout=60.0,
    )
    if status != 200 or not isinstance(feed, dict):
        raise AssertionError(f"拉取 Feed 失败: HTTP {status} {feed}")

    items = feed.get("items") or []
    channel_counts = feed.get("channelCounts") or {}
    vector_count = int(channel_counts.get("vector", 0) or 0)
    if not items:
        raise AssertionError(f"Feed 返回空列表，channelCounts={channel_counts}")
    if vector_count <= 0:
        raise AssertionError(
            "向量通道贡献 0 条候选：检查 note_embedding/user_embedding 空间标识是否与 "
            f"retrieval-space.ts 一致；channelCounts={channel_counts}"
        )
    result: dict[str, Any] = {
        "sessionId": session_id,
        "items": len(items),
        "noteIds": [item.get("noteId") for item in items],
        "channelCounts": channel_counts,
        "timing": feed.get("timing"),
    }
    if len(items) < page_size:
        # 页未填满时补一次大页探测：能区分“快照本身不足”与“首屏组装阶段丢弃”，
        # 这是排查空页/半空页最省时间的一条证据。
        status, probeSession = request_json(
            "POST", api_base_url + "/api/v1/feed/session", payload={}, token=token
        )
        probeId = (
            probeSession.get("sessionId")
            if status in (200, 201) and isinstance(probeSession, dict)
            else None
        )
        if isinstance(probeId, str) and probeId:
            status, probeFeed = request_json(
                "GET",
                f"{api_base_url}/api/v1/feed?sessionId={probeId}&pageSize=50",
                token=token,
                timeout=60.0,
            )
            if status == 200 and isinstance(probeFeed, dict):
                result["probePageSize50"] = len(probeFeed.get("items") or [])
    return result


def assert_feed_items_are_visible(dsn: str, note_ids: Sequence[int]) -> None:
    """断言返回的笔记在数据库里确实是 APPROVED + PUBLIC。"""
    if not note_ids:
        return
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT COUNT(*) FROM note
                WHERE id = ANY(%s) AND status = 'APPROVED' AND visibility = 'PUBLIC'
                """,
                (list(note_ids),),
            )
            visible = int(cursor.fetchone()[0])
            if visible != len(note_ids):
                raise AssertionError(
                    f"Feed 返回了 {len(note_ids) - visible} 条非 APPROVED/PUBLIC 笔记"
                )
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="向量召回全栈验收")
    parser.add_argument("--phase", choices=["seed", "verify"], required=True)
    parser.add_argument("--dsn", required=True, help="PostgreSQL 连接串")
    parser.add_argument("--api-base-url", default="http://127.0.0.1:8082")
    parser.add_argument("--fixture-dir", type=Path, default=None, help="seed 阶段必填")
    parser.add_argument("--email", default=DEFAULT_EMAIL)
    parser.add_argument("--password", default=DEFAULT_PASSWORD)
    parser.add_argument("--model-name", default=DEFAULT_MODEL_NAME)
    parser.add_argument("--model-version", default=DEFAULT_MODEL_VERSION)
    parser.add_argument("--min-coverage", type=float, default=DEFAULT_MIN_COVERAGE)
    parser.add_argument(
        "--min-indexed-ratio",
        type=float,
        default=0.9,
        help="已索引笔记占库内笔记的最低比例（验证窗口笔记允许缺席）",
    )
    parser.add_argument("--ready-timeout", type=float, default=120.0)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """按阶段执行：seed 建数据，verify 断言空间与在线 Feed。"""
    args = parse_args(argv)
    api_base_url = args.api_base_url.rstrip("/")
    wait_for_backend(api_base_url, args.ready_timeout)

    if args.phase == "seed":
        if args.fixture_dir is None:
            raise SystemExit("seed 阶段必须提供 --fixture-dir")
        status, body = request_json(
            "POST",
            api_base_url + "/api/v1/auth/register",
            payload={
                "nickname": "召回冒烟用户",
                "email": args.email,
                "password": args.password,
            },
        )
        if status not in (200, 201) or not isinstance(body, dict):
            raise AssertionError(f"注册冒烟用户失败: HTTP {status} {body}")
        user_id = body.get("userId")
        if not isinstance(user_id, int):
            raise AssertionError(f"注册响应缺少 userId: {body}")
        seeded = seed_database(args.dsn, args.fixture_dir, user_id)
        print(
            f"seeded user_id={user_id} users={seeded['users']} notes={seeded['notes']}"
        )
        return 0

    user_id, token = login(api_base_url, args.email, args.password)
    connection = connect(args.dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT COUNT(*) FROM note")
            expected_notes = int(cursor.fetchone()[0])
    finally:
        connection.close()

    space = assert_space_integrity(
        args.dsn,
        model_name=args.model_name,
        model_version=args.model_version,
        user_id=user_id,
        expected_notes=expected_notes,
        min_coverage=args.min_coverage,
        min_indexed_ratio=args.min_indexed_ratio,
    )
    hidden_note = assert_ann_respects_visibility(
        args.dsn,
        model_name=args.model_name,
        model_version=args.model_version,
    )
    feed = assert_feed_uses_vector_channel(api_base_url, token)
    assert_feed_items_are_visible(
        args.dsn, [int(item) for item in feed["noteIds"] if item is not None]
    )

    print(
        "recall online ok: "
        f"space={args.model_name}@{args.model_version} notes={space['notes']} "
        f"coverage={space['coverage']} space_users={space['space_users']} "
        f"smoke_user_vectors={space['user_vectors']} "
        f"items={feed['items']} vector={feed['channelCounts'].get('vector')} "
        f"hidden_note={hidden_note} noteIds={feed['noteIds']}"
    )
    print(
        f"recall feed detail: channelCounts={feed['channelCounts']} "
        f"timing={feed['timing']} probePageSize50={feed.get('probePageSize50')}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
