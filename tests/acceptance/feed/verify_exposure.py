#!/usr/bin/env python3
"""客户端可视曝光闭环验收：可视上报 → 幂等落库 → 来源隔离 → 鉴权边界。

断言链（全部打在真实 PostgreSQL + 真实后端上）：

1. 登录后创建 Feed 会话并拉一页，服务端写出 ``source='PAGE'`` 的候选曝光，
   响应里的 ``policyVersion`` 必须非空且与库内 PAGE/CLIENT 行一致；
2. 只对首页前两条笔记上报 ``source='CLIENT'`` 可视曝光，返回 accepted=2；
3. 同一批 ``eventId`` 原样重发，返回 accepted=0 / duplicate=2，库内行数不增加；
4. 不可见笔记（不存在的 noteId）被拒，不落库；他人会话的上报同样被拒；
5. 未登录上报返回 401，空批返回 400；
6. 上报 click/dwell/share 三类客户端行为，重发全计 duplicate，非法停留与不可见笔记被拒；
7. 写入一条曝光后的点赞事实，供 ``backend/scripts/export_training_events.py`` 归因。

为什么不用单元测试替代：单测只能证明 SQL 拼接与分支，证明不了
「唯一索引确实存在、ON CONFLICT 真的吞掉重放、PAGE 与 CLIENT 真的分列」。
这些恰恰是训练负样本可信度的前提。

运行示例::

    python tests/acceptance/feed/verify_exposure.py \\
        --dsn "postgresql://postgres:postgres@127.0.0.1:5432/recsys" \\
        --api-base-url http://127.0.0.1:8082
"""

from __future__ import annotations

import argparse
import json
import re
import time
import urllib.error
import urllib.request
from typing import Any, Sequence

DEFAULT_EMAIL = "exposure-smoke@example.com"
DEFAULT_PASSWORD = "exposure-smoke-pass-123"
DEFAULT_NICKNAME = "曝光冒烟用户"
DEFAULT_PAGE_SIZE = 10
MISSING_NOTE_ID = 999_999_999
# 策略号格式：<召回空间 model@version>|<排序策略>，两段都只允许安全字符。
POLICY_VERSION_PATTERN = re.compile(r"^[A-Za-z0-9_.:@+-]{1,32}\|[A-Za-z0-9_.:@+-]{1,32}$")
MAX_POLICY_VERSION_LENGTH = 64


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
def unwrap_envelope(body: Any) -> Any:
    """去掉后端统一响应包裹 ``{code,message,data,timestamp}``。"""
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
            return response.status, unwrap_envelope(json.loads(body) if body else None)
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        try:
            return error.code, unwrap_envelope(json.loads(body) if body else None)
        except json.JSONDecodeError:
            return error.code, body


def wait_for_backend(api_base_url: str, timeout_seconds: float) -> None:
    """轮询公开且无必填参数的端点，区分「服务未起」与「业务报错」。

    不用 /actuator/health（Kafka 未启动可能影响健康判定），也不用 /api/v1/notes
    （userId 必填，缺参 400，无法判断服务是否真的起来了）。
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
    """延迟导入 psycopg2：纯参数校验路径不需要数据库驱动也能被 import。"""
    import psycopg2

    return psycopg2.connect(dsn)


def count_page_rows(dsn: str, user_id: int, session_id: str) -> int:
    """统计同一会话的 PAGE 候选曝光行数（服务端返回页面即写）。"""
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT COUNT(*) FROM feed_exposure "
                "WHERE user_id = %s AND session_id = %s AND source = 'PAGE'",
                (user_id, session_id),
            )
            return int(cursor.fetchone()[0])
    finally:
        connection.close()


def fetch_page_policies(dsn: str, user_id: int, session_id: str) -> list[str]:
    """取同一会话 PAGE 行的策略号，用于断言整页口径一致。"""
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT policy_version FROM feed_exposure "
                "WHERE user_id = %s AND session_id = %s AND source = 'PAGE'",
                (user_id, session_id),
            )
            return [str(row[0]) for row in cursor.fetchall()]
    finally:
        connection.close()


def fetch_client_rows(dsn: str, user_id: int, event_ids: Sequence[str]) -> list[tuple]:
    """取客户端上报的曝光行，用于断言来源、幂等、实验字段与策略号。"""
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT event_id, source, note_id, position, experiment, bucket, "
                "       dwell_ms, visible_ratio, policy_version "
                "FROM feed_exposure "
                "WHERE user_id = %s AND event_id = ANY(%s) "
                "ORDER BY event_id",
                (user_id, list(event_ids)),
            )
            return list(cursor.fetchall())
    finally:
        connection.close()


def insert_like_interaction(dsn: str, user_id: int, note_id: int) -> None:
    """写入一条点赞事实，模拟「曝光之后发生互动」，供归因导出步骤使用。

    这里直接写 ``behavior_event`` 而不是调点赞接口：验收目标是归因与样本链路，
    不是点赞接口本身；用一条确定时间戳的事实可以避免依赖 Kafka 消费者是否在跑。
    """
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO behavior_event "
                "(user_id, note_id, event_type, scene, position, watch_time, dwell_time) "
                "VALUES (%s, %s, 'like', 'FEED', 0, 0, 0)",
                (user_id, note_id),
            )
        connection.commit()
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# 在线流程
# --------------------------------------------------------------------------- #
def ensure_user(
    api_base_url: str,
    email: str,
    password: str,
    nickname: str = DEFAULT_NICKNAME,
) -> None:
    """注册冒烟账号；已存在（409）视为成功，保证脚本可重复执行。"""
    status, body = request_json(
        "POST",
        api_base_url + "/api/v1/auth/register",
        payload={"nickname": nickname, "email": email, "password": password},
    )
    if status in (200, 201):
        return
    if status == 409:
        return
    raise AssertionError(f"注册曝光冒烟用户失败: HTTP {status} {body}")


def login(api_base_url: str, email: str, password: str) -> tuple[int, str]:
    """登录冒烟账号，返回 (userId, accessToken)；登录端点合法状态码是 201。"""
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


def fetch_feed_note_ids(
    api_base_url: str, token: str, page_size: int
) -> tuple[str, list[int], str]:
    """创建一个会话并拉一页，返回 (sessionId, 前 page_size 条 noteId, 策略号)。"""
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
    note_ids = [int(item["noteId"]) for item in items if item.get("noteId")]
    policy_version = feed.get("policyVersion")
    if not isinstance(policy_version, str) or not policy_version:
        raise AssertionError(f"Feed 响应缺少 policyVersion: {feed}")
    if len(policy_version) > MAX_POLICY_VERSION_LENGTH:
        raise AssertionError(f"policyVersion 超过列宽上限: {policy_version!r}")
    if not POLICY_VERSION_PATTERN.match(policy_version):
        raise AssertionError(f"policyVersion 格式非法: {policy_version!r}")
    return session_id, note_ids, policy_version


def report(api_base_url: str, token: str | None, events: list[dict[str, Any]]) -> tuple[int, Any]:
    """调用曝光上报端点。"""
    return request_json(
        "POST",
        api_base_url + "/api/v1/feed/exposure",
        payload={"events": events},
        token=token,
    )


def fetch_behavior_rows(dsn: str, user_id: int, event_ids: Sequence[str]) -> list[tuple]:
    """取客户端行为事实行，断言类型、停留秒数与来源会话列。"""
    connection = connect(dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT event_id, event_type, scene, request_id, watch_time, dwell_time "
                "FROM behavior_event "
                "WHERE user_id = %s AND event_id = ANY(%s) "
                "ORDER BY event_id",
                (user_id, list(event_ids)),
            )
            return list(cursor.fetchall())
    finally:
        connection.close()


def report_behavior(
    api_base_url: str, token: str | None, events: Sequence[dict[str, Any]]
) -> tuple[int, Any]:
    """调用客户端行为上报端点（必须登录）。"""
    return request_json(
        "POST",
        api_base_url + "/api/v1/behavior/events",
        payload={"events": list(events)},
        token=token,
    )


def assert_report_result(status: int, body: Any, expected: dict[str, int], label: str) -> None:
    """核对单次上报的计数三元组；失败时把原始响应带进断言信息。"""
    if status != 201 and status != 200:
        raise AssertionError(f"{label} 失败: HTTP {status} {body}")
    if not isinstance(body, dict):
        raise AssertionError(f"{label} 响应不是对象: {body}")
    actual = {key: int(body.get(key, -1)) for key in expected}
    if actual != expected:
        raise AssertionError(f"{label} 计数不符: 期望 {expected} 实际 {actual}（原始 {body}）")


def verify(api_base_url: str, dsn: str, email: str, password: str, page_size: int) -> dict[str, Any]:
    """执行完整断言链，返回一份可直接写进证据的摘要。"""
    ensure_user(api_base_url, email, password)
    user_id, token = login(api_base_url, email, password)
    session_id, note_ids, policy_version = fetch_feed_note_ids(
        api_base_url, token, page_size
    )
    if len(note_ids) < 2:
        raise AssertionError(f"Feed 返回笔记不足 2 条（实际 {len(note_ids)}），无法构造曝光批次")
    target = note_ids[:2]

    events = [
        {
            "eventId": f"{session_id}:{note_id}",
            "noteId": note_id,
            "sessionId": session_id,
            "position": index,
            "visibleRatio": 0.8,
        }
        for index, note_id in enumerate(target)
    ]

    status, body = report(api_base_url, token, events)
    assert_report_result(status, body, {"accepted": 2, "duplicate": 0, "rejected": 0}, "首次上报")

    # 同一批 eventId 原样重发：唯一索引 + ON CONFLICT DO NOTHING 必须让第二次全部计为重复。
    status, body = report(api_base_url, token, events)
    assert_report_result(status, body, {"accepted": 0, "duplicate": 2, "rejected": 0}, "重复上报")

    rows = fetch_client_rows(dsn, user_id, [event["eventId"] for event in events])
    if len(rows) != 2:
        raise AssertionError(f"CLIENT 曝光行数应为 2（幂等生效），实际 {len(rows)}: {rows}")
    for (
        event_id,
        source,
        note_id,
        position,
        experiment,
        bucket,
        dwell_ms,
        ratio,
        row_policy,
    ) in rows:
        if source != "CLIENT":
            raise AssertionError(f"event_id={event_id} 的 source 应为 CLIENT，实际 {source}")
        if int(note_id) not in target:
            raise AssertionError(f"event_id={event_id} 落了未上报的 note_id={note_id}")
        if int(position) not in (0, 1):
            raise AssertionError(f"event_id={event_id} 的 position 异常: {position}")
        if experiment is None:
            raise AssertionError(f"event_id={event_id} 未写入实验列（无实验时为空串）")
        if bucket is None:
            raise AssertionError(f"event_id={event_id} 未写入分桶")
        if int(dwell_ms) != 0:
            raise AssertionError(f"event_id={event_id} 未带 dwellMs 时应落 0，实际 {dwell_ms}")
        if ratio is None or not (0.0 <= float(ratio) <= 1.0):
            raise AssertionError(f"event_id={event_id} 的 visible_ratio 异常: {ratio}")
        if str(row_policy) != policy_version:
            raise AssertionError(
                f"event_id={event_id} 的策略号应为 {policy_version!r}，实际 {row_policy!r}"
            )

    page_rows = count_page_rows(dsn, user_id, session_id)
    if page_rows < 2:
        raise AssertionError(f"同一会话应存在 PAGE 候选曝光行，实际 {page_rows}")
    for page_policy in fetch_page_policies(dsn, user_id, session_id):
        if page_policy != policy_version:
            raise AssertionError(
                f"PAGE 行策略号应为 {policy_version!r}，实际 {page_policy!r}"
            )

    # ── 客户端行为事实：补齐点击/停留/分享三类没有 Kafka 生产者的标签 ──
    behavior_events = [
        {
            "eventId": f"{session_id}:{target[0]}:click",
            "noteId": target[0],
            "type": "click",
            "sessionId": session_id,
        },
        {
            "eventId": f"{session_id}:{target[1]}:dwell",
            "noteId": target[1],
            "type": "dwell",
            "sessionId": session_id,
            "dwellMs": 6_000,
        },
        {
            "eventId": f"{session_id}:{target[0]}:share",
            "noteId": target[0],
            "type": "share",
            "sessionId": session_id,
        },
    ]
    status, body = report_behavior(api_base_url, token, behavior_events)
    assert_report_result(
        status, body, {"accepted": 3, "duplicate": 0, "rejected": 0}, "行为首次上报"
    )

    status, body = report_behavior(api_base_url, token, behavior_events)
    assert_report_result(
        status, body, {"accepted": 0, "duplicate": 3, "rejected": 0}, "行为重复上报"
    )

    behavior_rows = fetch_behavior_rows(
        dsn, user_id, [event["eventId"] for event in behavior_events]
    )
    if len(behavior_rows) != 3:
        raise AssertionError(f"行为事实应为 3 行，实际 {len(behavior_rows)}: {behavior_rows}")
    by_type = {str(row[1]): row for row in behavior_rows}
    if set(by_type) != {"click", "dwell", "share"}:
        raise AssertionError(f"行为类型不完整: {sorted(by_type)}")
    for event_id, _event_type, scene, request_id, watch_time, dwell_time in behavior_rows:
        if str(scene) != "FEED":
            raise AssertionError(f"event_id={event_id} 的 scene 应为 FEED，实际 {scene}")
        if str(request_id) != session_id:
            raise AssertionError(f"event_id={event_id} 的 request_id 应为会话 ID")
    dwell_row = by_type["dwell"]
    if int(dwell_row[5]) != 6 or int(dwell_row[4]) != 6:
        raise AssertionError(f"dwell 秒数应为 6，实际 {dwell_row[4]}/{dwell_row[5]}")

    # 停留量纲/缺失必须被拒，不能把亚秒噪声或空值写成停留正样本。
    status, body = report_behavior(
        api_base_url,
        token,
        [
            {
                "eventId": f"{session_id}:{target[0]}:nodwell",
                "noteId": target[0],
                "type": "dwell",
                "sessionId": session_id,
            },
            {
                "eventId": f"{session_id}:{target[1]}:subsecond",
                "noteId": target[1],
                "type": "dwell",
                "sessionId": session_id,
                "dwellMs": 999,
            },
        ],
    )
    assert_report_result(
        status, body, {"accepted": 0, "duplicate": 0, "rejected": 2}, "非法停留"
    )

    # 不可见笔记的点击不得落库。
    status, body = report_behavior(
        api_base_url,
        token,
        [
            {
                "eventId": f"{session_id}:{MISSING_NOTE_ID}:click",
                "noteId": MISSING_NOTE_ID,
                "type": "click",
                "sessionId": session_id,
            }
        ],
    )
    assert_report_result(
        status, body, {"accepted": 0, "duplicate": 0, "rejected": 1}, "不可见笔记行为"
    )

    # 鉴权与契约边界：匿名 401，空批 400。
    status, body = report_behavior(api_base_url, None, behavior_events)
    if status != 401:
        raise AssertionError(f"匿名行为上报应返回 401，实际 HTTP {status} {body}")
    status, body = report_behavior(api_base_url, token, [])
    if status != 400:
        raise AssertionError(f"空批行为上报应返回 400，实际 HTTP {status} {body}")

    # 不可见笔记（不存在）必须被拒，且不产生行。
    missing_event = {
        "eventId": f"{session_id}:{MISSING_NOTE_ID}",
        "noteId": MISSING_NOTE_ID,
        "sessionId": session_id,
        "position": 2,
    }
    status, body = report(api_base_url, token, [missing_event])
    assert_report_result(status, body, {"accepted": 0, "duplicate": 0, "rejected": 1}, "不可见笔记")
    if fetch_client_rows(dsn, user_id, [missing_event["eventId"]]):
        raise AssertionError("不可见笔记不应落库")

    # 他人会话：另一个用户拿同一 eventId 上报，必须被拒且不产生该用户的行。
    other_email = "other-" + email
    ensure_user(api_base_url, other_email, password, nickname=DEFAULT_NICKNAME + "B")
    other_user_id, other_token = login(api_base_url, other_email, password)
    status, body = report(api_base_url, other_token, events)
    assert_report_result(status, body, {"accepted": 0, "duplicate": 0, "rejected": 2}, "他人会话")
    if fetch_client_rows(dsn, other_user_id, [event["eventId"] for event in events]):
        raise AssertionError("他人会话的曝光不应落库")

    # 鉴权边界：匿名上报必须 401。
    status, body = report(api_base_url, None, events)
    if status != 401:
        raise AssertionError(f"匿名上报应返回 401，实际 HTTP {status} {body}")

    # 契约边界：空批必须 400（前端 bug 不应静默通过）。
    status, body = report(api_base_url, token, [])
    if status != 400:
        raise AssertionError(f"空批上报应返回 400，实际 HTTP {status} {body}")

    # 造一条「曝光后互动」事实，供后续 export_training_events 的归因步骤消费。
    insert_like_interaction(dsn, user_id, target[0])

    return {
        "userId": user_id,
        "sessionId": session_id,
        "noteIds": target,
        "policyVersion": policy_version,
        "clientRows": len(rows),
        "pageRows": page_rows,
        "idempotentReplay": "accepted=0,duplicate=2",
        "behaviorRows": len(behavior_rows),
        "behaviorTargets": sorted(by_type),
        "behaviorIdempotentReplay": "accepted=0,duplicate=3",
        "foreignSessionRejected": 2,
        "attributionSeed": {"noteId": target[0], "eventType": "like"},
    }


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数。"""
    parser = argparse.ArgumentParser(description="客户端可视曝光闭环验收")
    parser.add_argument("--dsn", required=True, help="PostgreSQL DSN")
    parser.add_argument(
        "--api-base-url", default="http://127.0.0.1:8082", help="后端基址"
    )
    parser.add_argument("--email", default=DEFAULT_EMAIL, help="冒烟账号邮箱")
    parser.add_argument("--password", default=DEFAULT_PASSWORD, help="冒烟账号密码")
    parser.add_argument("--page-size", type=int, default=DEFAULT_PAGE_SIZE)
    parser.add_argument("--ready-timeout", type=float, default=120.0)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：等待后端就绪后执行完整断言链并打印摘要。"""
    args = parse_args(argv)
    api_base_url = args.api_base_url.rstrip("/")
    wait_for_backend(api_base_url, args.ready_timeout)
    summary = verify(api_base_url, args.dsn, args.email, args.password, args.page_size)
    print("曝光闭环验收通过: " + json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
