#!/usr/bin/env python3
"""Elasticsearch 启用态「读路径」黑盒验收：搜索命中 → 计数 → 剔除。

运行前提：
1. infra/docker 的 docker compose 已启动（Elasticsearch 9.1 @127.0.0.1:9200，无认证）；
2. 后端已以 APP_ELASTICSEARCH_ENABLED=true 运行（默认端口 8082），且 Kafka 可用
   ——索引必须由真实消费者写入，本脚本不再直接往 ES 写文档；
3. 存在一个 role=ADMIN 的账号（公共注册只能拿到 USER）。

为什么不再直接往 ES 写快照：发布笔记时后端会同时写入 `note_created` 与
`note_status_changed(PENDING)` 两条 outbox 事件，relay 投递后真实消费者会立刻删除
该笔记的索引文档。因此任何「绕过审核流程直接写 ES」的捷径都会被消费端纠正，
读路径验收必须建立在真实写入之上。
写入链路的死信、重放与停放由同目录的 verify_es_kafka.py 验收。

命令示例：
    python tests/acceptance/search-es/verify_es.py \
        --admin-email admin@example.com --admin-password admin-pass-123

流程（全部走 HTTP，不读进程内对象）：
a. admin_login：ADMIN 账号登录；
b. register / publish_note：注册普通用户并发布笔记（初始 PENDING）；
c. approve：管理端置 APPROVED，等待消费者把快照写进 `notes` 索引；
d. search_hit：轮询 GET /api/v1/search?q=<前缀> 直到命中该笔记；
e. like_count_field：命中项 must 带数字型 likeCount；
f. es_doc_approved：直查 ES `notes` 索引，文档存在且 status=APPROVED；
g. reject + search_excluded：管理端置 REJECTED，HTTP 搜索与 ES 文档都必须消失；
h. 输出 {checks:[{name,passed,detail}], passed}，全过退出码 0，否则 1。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable
from uuid import uuid4

DEFAULT_API_BASE_URL = "http://localhost:8082"
DEFAULT_ES_URL = "http://localhost:9200"


def http_json(
    url: str,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, Any]]:
    """发送 JSON 请求并返回状态码/响应体，HTTP 错误也转换为结构化结果。"""
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            payload = json.loads(exc.read())
        except (json.JSONDecodeError, OSError):
            payload = {"raw": "non-json error body"}
        return exc.code, payload


def wait_until(
    predicate: Callable[[], bool],
    timeout: float,
    interval: float = 1.0,
    desc: str = "condition",
) -> bool:
    """轮询直到谓词成立或超时；谓词内部异常按不成立处理。"""
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return True
        except Exception as exc:  # noqa: BLE001 - 轮询期间任何网络/解析错误都算未命中
            last_error = exc
        time.sleep(interval)
    print(f"wait_until timed out: {desc} ({last_error})", file=sys.stderr)
    return False


class Checker:
    """收集黑盒检查结果并按 name/passed/detail 记录，最终输出 JSON 并设置退出码。"""

    def __init__(self) -> None:
        self.checks: list[dict[str, Any]] = []

    def record(self, name: str, passed: bool, detail: Any) -> None:
        self.checks.append({"name": name, "passed": passed, "detail": detail})

    def finish(self) -> int:
        all_passed = all(check["passed"] for check in self.checks)
        print(
            json.dumps(
                {"checks": self.checks, "passed": all_passed}, ensure_ascii=False
            )
        )
        return 0 if all_passed else 1


def api_search_hits(
    api_base: str,
    keyword: str,
    note_id: int | None,
    token: str | None,
) -> list[dict[str, Any]]:
    """调用 GET /api/v1/search?q=... 并返回 items（可只保留指定 noteId）；异常时返回空列表。"""
    status, payload = http_json(
        f"{api_base}/api/v1/search?q={keyword}", token=token
    )
    if status != 200:
        return []
    data = payload.get("data")
    if not isinstance(data, dict):
        return []
    items = data.get("items")
    if not isinstance(items, list):
        return []
    if note_id is not None:
        return [
            item
            for item in items
            if isinstance(item, dict) and item.get("id") == note_id
        ]
    return [item for item in items if isinstance(item, dict)]


def login(api_base: str, email: str, password: str) -> str | None:
    """登录取 access token；失败返回 None。"""
    status, payload = http_json(
        f"{api_base}/api/v1/auth/login",
        method="POST",
        body={"email": email, "password": password},
    )
    data = payload.get("data") if isinstance(payload.get("data"), dict) else None
    token = data.get("accessToken") if isinstance(data, dict) else None
    return token if isinstance(token, str) and token else None


def es_doc_summary(es_url: str, note_id: int) -> tuple[int, dict[str, Any] | None]:
    """直查 ES 索引里该笔记的快照（term 精确匹配 id 字段），返回 (状态码, _source)。"""
    status, payload = http_json(
        f"{es_url}/notes/_search",
        method="POST",
        body={"query": {"term": {"id": note_id}}},
    )
    if status != 200:
        return status, None
    hits = payload.get("hits") if isinstance(payload, dict) else None
    rows = hits.get("hits") if isinstance(hits, dict) else None
    if not isinstance(rows, list) or not rows:
        return 404, None
    source = rows[0].get("_source") if isinstance(rows[0], dict) else None
    return 200, source if isinstance(source, dict) else None


def verify(args: argparse.Namespace) -> int:
    """执行「真实写入 → HTTP 搜索命中 → ES 快照 → 驳回剔除」的读路径检查。"""
    checker = Checker()
    api_base = args.api_base_url
    es_url = args.es_url
    timeout = args.timeout

    # a. ADMIN 登录：审核端点靠它拿权限。
    admin_token = login(api_base, args.admin_email, args.admin_password)
    checker.record(
        "admin_login",
        admin_token is not None,
        {"email": args.admin_email, "has_access_token": admin_token is not None},
    )
    if admin_token is None:
        for name in (
            "register",
            "publish_note",
            "approve",
            "search_hit",
            "like_count_field",
            "es_doc_approved",
            "reject",
            "search_excluded",
        ):
            checker.record(name, False, {"detail": "skipped: admin login failed"})
        return checker.finish()

    # b. 注册普通用户并发布笔记（标题带唯一前缀，保证搜索词只命中本用例）。
    prefix = f"es-accept-{uuid4().hex[:8]}"
    email = f"{prefix}@example.com"
    password = "accept-pass-123"
    status, register = http_json(
        f"{api_base}/api/v1/auth/register",
        method="POST",
        body={"nickname": prefix, "email": email, "password": password},
    )
    register_ok = status in (200, 201) and isinstance(register.get("data"), dict)
    checker.record(
        "register",
        register_ok,
        {"status": status, "data": register.get("data") if register_ok else register},
    )
    token = login(api_base, email, password) if register_ok else None

    title = f"{prefix} note"
    status, published = http_json(
        f"{api_base}/api/v1/notes",
        method="POST",
        body={
            "title": title,
            "content": f"black-box acceptance note for {prefix}",
            "visibility": "PUBLIC",
            "tags": ["es-accept"],
        },
        token=token,
    )
    note_data = (
        published.get("data") if isinstance(published.get("data"), dict) else None
    )
    note_id = note_data.get("id") if isinstance(note_data, dict) else None
    note_ok = isinstance(note_id, int) and note_id > 0
    checker.record(
        "publish_note",
        status in (200, 201) and note_ok,
        {"status": status, "note_id": note_id, "title": title},
    )
    if not note_ok:
        for name in (
            "approve",
            "search_hit",
            "like_count_field",
            "es_doc_approved",
            "reject",
            "search_excluded",
        ):
            checker.record(name, False, {"detail": "skipped: publish failed"})
        return checker.finish()

    # c. 审核通过：索引由 Kafka 消费者写入，这里只触发并等待。
    approve_status, _ = http_json(
        f"{api_base}/api/v1/admin/notes/{note_id}/status",
        method="POST",
        body={"status": "APPROVED"},
        token=admin_token,
    )

    def indexed() -> bool:
        status_code, source = es_doc_summary(es_url, note_id)
        return (
            status_code == 200
            and source is not None
            and source.get("status") == "APPROVED"
        )

    approve_ok = approve_status in (200, 201) and wait_until(
        indexed, timeout, 1.0, "note indexed after approval"
    )
    checker.record(
        "approve",
        approve_ok,
        {"approve_status": approve_status, "indexed": approve_ok},
    )

    # d. HTTP 搜索必须命中：这是用户实际看到的读路径。
    def search_hits() -> bool:
        return len(api_search_hits(api_base, prefix, note_id, token)) > 0

    hit = wait_until(search_hits, timeout, 1.0, "search hit for note")
    checker.record("search_hit", hit, {"keyword": prefix, "note_id": note_id})

    # e. 命中项必须带可用的点赞数（前端排序/展示依赖该字段）。
    hit_items = api_search_hits(api_base, prefix, note_id, token)
    item = hit_items[0] if hit_items else {}
    like_count = item.get("likeCount")
    like_ok = (
        hit
        and isinstance(like_count, (int, float))
        and not isinstance(like_count, bool)
    )
    checker.record(
        "like_count_field",
        like_ok,
        {"likeCount": like_count, "hit": item if hit else None},
    )

    # f. 直查 ES：文档存在且快照状态为 APPROVED（与搜索 filter 双向对齐）。
    doc_status, doc = es_doc_summary(es_url, note_id)
    checker.record(
        "es_doc_approved",
        doc_status == 200 and doc is not None and doc.get("status") == "APPROVED",
        {"status": doc_status, "es_status": doc.get("status") if doc else None},
    )

    # g. 驳回后必须从搜索与索引中消失，避免被拒绝内容继续可检索。
    reject_status, _ = http_json(
        f"{api_base}/api/v1/admin/notes/{note_id}/status",
        method="POST",
        body={"status": "REJECTED"},
        token=admin_token,
    )
    checker.record(
        "reject",
        reject_status in (200, 201),
        {"reject_status": reject_status},
    )

    def excluded() -> bool:
        status_code, source = es_doc_summary(es_url, note_id)
        gone = status_code == 404 and source is None
        return gone and len(api_search_hits(api_base, prefix, note_id, token)) == 0

    excluded_ok = wait_until(excluded, timeout, 1.0, "note excluded from search")
    checker.record(
        "search_excluded",
        excluded_ok,
        {"keyword": prefix, "note_id": note_id},
    )

    return checker.finish()


def main() -> None:
    """解析参数并执行黑盒验证；以 JSON 输出检查结果，全过退出 0，否则 1。"""
    parser = argparse.ArgumentParser(description="Elasticsearch 启用链路读路径黑盒验收")
    parser.add_argument(
        "--api-base-url",
        default=os.environ.get("API_BASE_URL", DEFAULT_API_BASE_URL),
    )
    parser.add_argument(
        "--es-url",
        default=os.environ.get("ES_URL", DEFAULT_ES_URL),
    )
    parser.add_argument(
        "--admin-email",
        default=os.environ.get("ADMIN_SMOKE_EMAIL", "admin@example.com"),
    )
    parser.add_argument(
        "--admin-password",
        default=os.environ.get("ADMIN_SMOKE_PASSWORD", ""),
    )
    parser.add_argument("--timeout", type=float, default=60.0)
    args = parser.parse_args()
    if not args.admin_password:
        print("必须提供 --admin-password 或 ADMIN_SMOKE_PASSWORD", file=sys.stderr)
        sys.exit(2)
    sys.exit(verify(args))


if __name__ == "__main__":
    main()
