#!/usr/bin/env python3
"""Elasticsearch 启用链路的黑盒 HTTP 契约检查。

运行前提：
1. infra/docker 的 docker compose 已启动（含 Elasticsearch 8.12 @127.0.0.1:9200，
   xpack.security.enabled=false，无认证）；
2. 后端已以 APP_ELASTICSEARCH_ENABLED=true 运行（默认端口 8082），例如：
   APP_ELASTICSEARCH_ENABLED=true npx tsx src/main.ts

命令示例：
    python tests/acceptance/search-es/verify_es.py
    python tests/acceptance/search-es/verify_es.py --api-base-url http://localhost:8082 \
        --es-url http://localhost:9200 --timeout 60

环境变量 API_BASE_URL / ES_URL 可覆盖同名默认值。

流程（全部走 HTTP，不读进程内对象）：
a. 注册唯一用户并登录拿 access token（POST /api/v1/auth/register、/api/v1/auth/login）；
b. 用 token 发布唯一前缀标题的笔记（POST /api/v1/notes）；
c. 笔记创建时 status=PENDING，而搜索索引消费端只索引 APPROVED+PUBLIC；审核通过所需的
   POST /api/v1/admin/audit/tasks/:id/review 与 POST /api/v1/admin/notes/:id/status 均受
   @Roles('ADMIN') 保护，公共注册只能得到 USER 角色，无法拿到 ADMIN JWT。因此本脚本按
   验收任务约定改用 ES REST 直接写入 APPROVED 快照（与 NoteSearchRepository.save 的文档
   结构一致），等价于审核通过后的索引态；note_created/note_status_changed -> 索引/删除
   的消费链路由 backend/ts-app 单元测试覆盖；
d. 轮询 GET /api/v1/search?q=<前缀>（查询参数名以 SearchQueryDto 的 q 为准）直到命中；
e. 断言命中结果包含该笔记且 likeCount 为数字；
f. 直查 ES GET /notes/_search 断言文档存在且 status=APPROVED；
g. 管理端置为 REJECTED 在本脚本中以 ES REST 删除文档替代（原因同 c）；
h. 轮询搜索直到不再返回该笔记；
i. 输出 {checks:[{name,passed,detail}], passed}，全过退出码 0，否则 1。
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
    timeout: float = 5.0,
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
    token: str,
) -> list[dict[str, Any]]:
    """调用 GET /api/v1/search?q=... 并返回 items；响应/包装异常时返回空列表。"""
    status, payload = http_json(f"{api_base}/api/v1/search?q={keyword}", token=token)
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
    return items


def verify(api_base: str, es_url: str, timeout: float) -> int:
    """执行注册->发布->索引->搜索命中->ES 快照->删除->搜索剔除 的全链路检查。"""
    checker = Checker()
    prefix = f"es-accept-{uuid4().hex[:8]}"
    email = f"{prefix}@example.com"
    password = "accept-pass-123"

    # a. 注册并登录拿 access token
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

    status, login = http_json(
        f"{api_base}/api/v1/auth/login",
        method="POST",
        body={"email": email, "password": password},
    )
    login_data = login.get("data") if isinstance(login.get("data"), dict) else None
    token = login_data.get("accessToken") if isinstance(login_data, dict) else None
    checker.record(
        "login",
        status in (200, 201) and isinstance(token, str) and len(token) > 0,
        {
            "status": status,
            "has_access_token": isinstance(token, str) and len(token) > 0,
        },
    )

    if not register_ok or not isinstance(token, str):
        checker.record(
            "publish_note", False, {"detail": "skipped: register/login failed"}
        )
        checker.record("index_doc_via_es", False, {"detail": "skipped: no token"})
        checker.record("search_hit", False, {"detail": "skipped: no token"})
        checker.record("like_count_field", False, {"detail": "skipped: no token"})
        checker.record("es_doc_approved", False, {"detail": "skipped: no token"})
        checker.record("es_delete", False, {"detail": "skipped: no token"})
        checker.record("search_excluded", False, {"detail": "skipped: no token"})
        return checker.finish()

    # b. 用 token 发布唯一标题的笔记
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
    note_ok = status in (200, 201) and isinstance(note_id, int) and note_id > 0
    checker.record(
        "publish_note",
        note_ok,
        {"status": status, "note_id": note_id, "title": title},
    )

    if not note_ok:
        checker.record("index_doc_via_es", False, {"detail": "skipped: publish failed"})
        checker.record("search_hit", False, {"detail": "skipped: no note id"})
        checker.record("like_count_field", False, {"detail": "skipped: no note id"})
        checker.record("es_doc_approved", False, {"detail": "skipped: no note id"})
        checker.record("es_delete", False, {"detail": "skipped: no note id"})
        checker.record("search_excluded", False, {"detail": "skipped: no note id"})
        return checker.finish()

    # c. 审核态模拟：ES REST 直接写入 APPROVED + PUBLIC 快照（原因见文件头注释）
    doc = {
        "id": note_id,
        "title": title,
        "content": f"black-box acceptance note for {prefix}",
        "userId": note_data.get("userId"),
        "authorName": note_data.get("userId"),
        "categoryId": note_data.get("categoryId"),
        "tags": ["es-accept"],
        "status": "APPROVED",
        "visibility": "PUBLIC",
        "likeCount": 0,
        "commentCount": 0,
        "createdAt": note_data.get("createdAt"),
        "location": None,
    }
    status, indexed = http_json(
        f"{es_url}/notes/_doc/{note_id}",
        method="PUT",
        body=doc,
    )
    index_ok = status in (200, 201) and indexed.get("result") in ("created", "updated")
    checker.record(
        "index_doc_via_es",
        index_ok,
        {"status": status, "result": indexed.get("result") if index_ok else indexed},
    )

    # d. 轮询搜索直到命中（超时 60s）
    def search_hits() -> bool:
        return len(api_search_hits(api_base, prefix, note_id, token)) > 0

    hit = wait_until(search_hits, timeout, desc="search hit for note")
    checker.record("search_hit", hit, {"keyword": prefix, "note_id": note_id})

    # e. 命中结果包含该笔记且 likeCount 为数字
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

    # f. 直查 ES 断言文档存在且 status=APPROVED
    status, es_search = http_json(
        f"{es_url}/notes/_search",
        method="POST",
        body={"query": {"term": {"id": note_id}}},
    )
    hits = es_search.get("hits", {}) if isinstance(es_search, dict) else {}
    total = hits.get("total")
    total_value = total.get("value") if isinstance(total, dict) else total
    sources = [
        h.get("_source", {})
        for h in hits.get("hits", [])
        if isinstance(h, dict) and isinstance(h.get("_source"), dict)
    ]
    es_ok = (
        status == 200
        and isinstance(total_value, int)
        and total_value >= 1
        and sources
        and sources[0].get("status") == "APPROVED"
    )
    checker.record(
        "es_doc_approved",
        es_ok,
        {
            "status": status,
            "total": total_value,
            "es_status": sources[0].get("status") if sources else None,
        },
    )

    # g. 删除态模拟：ES REST 删除文档（替代 ADMIN 置 REJECTED，原因见文件头注释）
    status, deleted = http_json(f"{es_url}/notes/_doc/{note_id}", method="DELETE")
    delete_ok = status in (200, 404) and deleted.get("result") in (
        "deleted",
        "not_found",
    )
    checker.record(
        "es_delete", delete_ok, {"status": status, "result": deleted.get("result")}
    )

    # h. 轮询搜索直到不再返回该笔记
    def search_excluded() -> bool:
        return len(api_search_hits(api_base, prefix, note_id, token)) == 0

    excluded = wait_until(search_excluded, timeout, desc="note excluded from search")
    checker.record("search_excluded", excluded, {"keyword": prefix, "note_id": note_id})

    return checker.finish()


def main() -> None:
    """解析参数并执行黑盒验证；以 JSON 输出检查结果，全过退出 0，否则 1。"""
    parser = argparse.ArgumentParser(description="Elasticsearch 启用链路黑盒验收")
    parser.add_argument(
        "--api-base-url",
        default=os.environ.get("API_BASE_URL", DEFAULT_API_BASE_URL),
    )
    parser.add_argument(
        "--es-url",
        default=os.environ.get("ES_URL", DEFAULT_ES_URL),
    )
    parser.add_argument("--timeout", type=float, default=60.0)
    args = parser.parse_args()
    sys.exit(verify(args.api_base_url, args.es_url, args.timeout))


if __name__ == "__main__":
    main()
