#!/usr/bin/env python3
"""社交互动的真实后端验收：点赞 / 收藏 / 评论 / 关注 的状态切换与计数一致性。

为什么需要它：CI 里已有的曝光闭环（`verify_exposure.py`）是直接往数据库插
`like` 互动行来验证归因，**绕过了社交 API**；前端 e2e 又是纯离线模式。
因此「用户点一下赞，接口返回什么、计数变了没有、列表里查得到吗、再点一下能不能取消」
这条最基本的链路一直没有端到端证据。本脚本补上这一段，并额外锁定两条容易回归的语义：

- toggle 语义：同一用户重复调用是「取消」而不是「再点一次 +1」；
- 计数口径：写接口返回的 count 必须与 `/notes/:id/likes`、`/notes/:id/favorites`
  这类只读事实计数一致，否则会出现「接口说 3 个赞、事实表只有 1 行」这类可见 bug。

运行前提：PostgreSQL 与后端已启动；脚本会用 `--dsn` 把自建笔记直接置为
APPROVED+PUBLIC（避开管理端审核，聚焦社交链路）。

命令示例：
    python tests/acceptance/social/verify_interactions.py \\
        --api-base-url http://127.0.0.1:8082 \\
        --dsn postgresql://recsys:recsys123@127.0.0.1:5432/recsys
"""

from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.request
from typing import Any
from uuid import uuid4

DEFAULT_API_BASE_URL = "http://localhost:8082"
DEFAULT_DSN = "postgresql://recsys:recsys123@localhost:5432/recsys"
# NestJS 对未显式声明 @HttpCode 的 POST 默认返回 201，本项目只有 register/notes/media
# 显式写了 201，like/follow/favorites 是「默认 201」。把成功状态写死成 200 会让整条
# 链路在 CI 里误红，因此统一用这个集合判断成功。
POST_OK = (200, 201)


def http_json(
    url: str,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> tuple[int, Any]:
    """发送 JSON 请求并返回 (状态码, 解包后的 data)；非 2xx 也返回解析后的响应体。"""
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, _unwrap(response.read())
    except urllib.error.HTTPError as exc:
        return exc.code, _unwrap(exc.read())


def _unwrap(raw: bytes) -> Any:
    """解开统一响应信封 {code,message,data}；非 JSON 返回 None。"""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    if isinstance(parsed, dict) and "data" in parsed:
        return parsed["data"]
    return parsed


def register_and_login(
    api_base: str, prefix: str
) -> tuple[tuple[int, str] | None, dict[str, Any]]:
    """注册随机用户并登录，返回 ((userId, token) | None, 诊断信息)。

    诊断信息里保留每一步的 HTTP 状态与错误体：登录失败时如果只报 ``null``，
    在 CI 里既分不清是注册被拒、口令校验失败还是响应结构变化，也无法判断
    该改脚本还是改后端。409（邮箱已存在）按幂等处理，直接走登录。
    """
    email = f"{prefix}-{uuid4().hex[:10]}@example.com"
    password = "social-pass-123"
    diagnostics: dict[str, Any] = {"email": email}

    status, body = http_json(
        f"{api_base}/api/v1/auth/register",
        method="POST",
        body={"nickname": prefix, "email": email, "password": password},
    )
    diagnostics["registerStatus"] = status
    if status not in (200, 201, 409):
        diagnostics["registerError"] = body
        return None, diagnostics

    status, payload = http_json(
        f"{api_base}/api/v1/auth/login",
        method="POST",
        body={"email": email, "password": password},
    )
    diagnostics["loginStatus"] = status
    if status not in (200, 201) or not isinstance(payload, dict):
        diagnostics["loginError"] = payload
        return None, diagnostics

    token = payload.get("accessToken")
    # AuthResponse 把用户投影放在 userId + profile，而不是嵌套 user 对象；
    # 只从 userId 取会让投影结构调整变成整个验收失败，因此 profile.id 作为兜底。
    user_id = payload.get("userId")
    if not isinstance(user_id, int):
        profile = payload.get("profile")
        if isinstance(profile, dict):
            user_id = profile.get("id")
    if not isinstance(token, str) or not token:
        diagnostics["loginError"] = "accessToken missing"
        diagnostics["loginBody"] = payload
        return None, diagnostics
    if not isinstance(user_id, int):
        diagnostics["loginError"] = "userId missing"
        diagnostics["loginBody"] = payload
        return None, diagnostics
    diagnostics["userId"] = user_id
    return (user_id, token), diagnostics


def publish_note(api_base: str, token: str, title: str) -> int | None:
    """发布一条公开笔记，返回 noteId（初始为 PENDING）。"""
    status, payload = http_json(
        f"{api_base}/api/v1/notes",
        method="POST",
        body={
            "title": title,
            "content": f"{title} 的正文内容，用于社交互动验收。",
            "visibility": "PUBLIC",
            "tags": ["social-acceptance"],
        },
        token=token,
    )
    note_id = payload.get("id") if isinstance(payload, dict) else None
    return note_id if status in (200, 201) and isinstance(note_id, int) else None


def approve_note(dsn: str, note_id: int) -> None:
    """直接把笔记置为 APPROVED+PUBLIC，跳过管理端审核以聚焦社交链路。"""
    import psycopg2

    conn = psycopg2.connect(dsn)
    try:
        with conn.cursor() as cur:
            # 只改必要字段：状态与可见性；affected=1 才说明笔记确实存在。
            cur.execute(
                "UPDATE note SET status = 'APPROVED', visibility = 'PUBLIC', "
                "updated_at = NOW() WHERE id = %s",
                (note_id,),
            )
            if cur.rowcount != 1:
                raise RuntimeError(f"note {note_id} not found when approving")
        conn.commit()
    finally:
        conn.close()


def like_count(api_base: str, note_id: int) -> int | None:
    """读取数据库点赞数（只读接口，不走 Redis 缓存）。"""
    status, payload = http_json(f"{api_base}/api/v1/notes/{note_id}/likes")
    count = payload.get("count") if isinstance(payload, dict) else None
    return count if status == 200 and isinstance(count, int) else None


def favorite_count(api_base: str, note_id: int) -> int | None:
    """读取数据库收藏数。"""
    status, payload = http_json(f"{api_base}/api/v1/notes/{note_id}/favorites")
    count = payload.get("count") if isinstance(payload, dict) else None
    return count if status == 200 and isinstance(count, int) else None


def list_comments(api_base: str, note_id: int) -> list[dict[str, Any]]:
    """读取顶层评论列表；失败返回空列表（由断言暴露）。"""
    status, payload = http_json(
        f"{api_base}/api/v1/notes/{note_id}/comments?page=0&size=20"
    )
    if status != 200 or not isinstance(payload, list):
        return []
    return [item for item in payload if isinstance(item, dict)]


def list_favorites(api_base: str, token: str) -> list[dict[str, Any]]:
    """读取当前用户收藏列表（第一页）。"""
    status, payload = http_json(
        f"{api_base}/api/v1/favorites?page=0&size=20", token=token
    )
    content = payload.get("content") if isinstance(payload, dict) else None
    if status != 200 or not isinstance(content, list):
        return []
    return [item for item in content if isinstance(item, dict)]


def followers(api_base: str, user_id: int) -> list[int]:
    """读取目标用户的粉丝 ID 列表。"""
    status, payload = http_json(f"{api_base}/api/v1/users/{user_id}/followers")
    if status != 200 or not isinstance(payload, list):
        return []
    return [item for item in payload if isinstance(item, int)]


class Checker:
    """收集检查结果，最后统一输出 JSON 并按全通过与否设置退出码。"""

    def __init__(self) -> None:
        self.checks: list[dict[str, Any]] = []

    def record(self, name: str, passed: bool, detail: Any) -> None:
        self.checks.append({"name": name, "passed": passed, "detail": detail})

    def finish(self) -> int:
        all_passed = all(check["passed"] for check in self.checks)
        print(json.dumps({"checks": self.checks, "passed": all_passed}, ensure_ascii=False))
        return 0 if all_passed else 1


def verify_like(api_base: str, token: str, note_id: int, checker: Checker) -> None:
    """点赞 → 取消点赞，并核对计数接口与详情展示计数。"""
    status, payload = http_json(
        f"{api_base}/api/v1/like", method="POST", body={"noteId": note_id}, token=token
    )
    liked = payload.get("liked") if isinstance(payload, dict) else None
    count = payload.get("count") if isinstance(payload, dict) else None
    # 首次点赞必须 liked=true 且计数为 1（脚本自建的笔记此前无人互动）。
    checker.record(
        "like_once", status in POST_OK and liked is True and count == 1, {"status": status, "count": count}
    )

    db_count = like_count(api_base, note_id)
    checker.record(
        "like_count_endpoint", db_count == 1, {"dbCount": db_count}
    )

    status, payload = http_json(
        f"{api_base}/api/v1/like", method="POST", body={"noteId": note_id}, token=token
    )
    liked = payload.get("liked") if isinstance(payload, dict) else None
    count = payload.get("count") if isinstance(payload, dict) else None
    # 第二次调用是「取消」，不是再加一次：这是 toggle 语义最容易回归的地方。
    checker.record(
        "like_toggle_off",
        status in POST_OK and liked is False and count == 0,
        {"status": status, "count": count},
    )


def verify_favorite(api_base: str, token: str, note_id: int, checker: Checker) -> None:
    """收藏 → 出现在收藏列表 → 取消收藏。"""
    status, payload = http_json(
        f"{api_base}/api/v1/favorites",
        method="POST",
        body={"noteId": note_id},
        token=token,
    )
    favorited = payload.get("favorited") if isinstance(payload, dict) else None
    checker.record(
        "favorite_on", status in POST_OK and favorited is True, {"status": status, "favorited": favorited}
    )

    ids = {item.get("id") for item in list_favorites(api_base, token)}
    checker.record(
        "favorite_listed",
        note_id in ids,
        {"noteId": note_id, "listedNoteIds": sorted(x for x in ids if isinstance(x, int))},
    )
    checker.record(
        "favorite_count_endpoint",
        favorite_count(api_base, note_id) == 1,
        {"dbCount": favorite_count(api_base, note_id)},
    )

    status, _ = http_json(
        f"{api_base}/api/v1/favorites/{note_id}", method="DELETE", token=token
    )
    ids_after = {item.get("id") for item in list_favorites(api_base, token)}
    checker.record(
        "favorite_removed",
        status in (200, 204) and note_id not in ids_after,
        {"status": status, "stillListed": note_id in ids_after},
    )


def verify_comment(api_base: str, token: str, note_id: int, checker: Checker) -> None:
    """发评论 → 列表可见 → 删除后消失。"""
    content = f"社交验收评论 {uuid4().hex[:8]}"
    status, payload = http_json(
        f"{api_base}/api/v1/comments",
        method="POST",
        body={"noteId": note_id, "content": content},
        token=token,
    )
    comment_id = payload.get("id") if isinstance(payload, dict) else None
    checker.record(
        "comment_created",
        status in (200, 201) and isinstance(comment_id, int),
        {"status": status, "commentId": comment_id},
    )
    if not isinstance(comment_id, int):
        return

    contents = [item.get("content") for item in list_comments(api_base, note_id)]
    checker.record("comment_listed", content in contents, {"content": content})

    status, _ = http_json(
        f"{api_base}/api/v1/comments/{comment_id}", method="DELETE", token=token
    )
    contents_after = [item.get("content") for item in list_comments(api_base, note_id)]
    checker.record(
        "comment_deleted",
        status in (200, 204) and content not in contents_after,
        {"status": status},
    )


def verify_follow(
    api_base: str, fan_token: str, author_id: int, fan_id: int, checker: Checker
) -> None:
    """关注作者 → 出现在粉丝列表 → 取消关注后消失。"""
    status, _ = http_json(
        f"{api_base}/api/v1/follow",
        method="POST",
        body={"userId": author_id},
        token=fan_token,
    )
    checker.record(
        "follow_created",
        status in POST_OK and fan_id in followers(api_base, author_id),
        {"status": status, "followerIds": followers(api_base, author_id)[:10]},
    )

    # 再次调用是取消关注（toggle 语义）。
    status, _ = http_json(
        f"{api_base}/api/v1/follow",
        method="POST",
        body={"userId": author_id},
        token=fan_token,
    )
    checker.record(
        "follow_toggled_off",
        status in POST_OK and fan_id not in followers(api_base, author_id),
        {"status": status},
    )


def verify_auth_guard(api_base: str, note_id: int, checker: Checker) -> None:
    """未登录调用写接口必须 401，避免匿名用户篡改计数。"""
    status, _ = http_json(
        f"{api_base}/api/v1/like", method="POST", body={"noteId": note_id}
    )
    checker.record("like_requires_auth", status == 401, {"status": status})


def main() -> int:
    """执行完整社交链路验收；任何一步不成立都以非零退出码结束。"""
    parser = argparse.ArgumentParser(description="社交互动接口验收")
    parser.add_argument("--api-base-url", default=DEFAULT_API_BASE_URL)
    parser.add_argument("--dsn", default=DEFAULT_DSN)
    args = parser.parse_args()

    checker = Checker()
    author, author_diag = register_and_login(args.api_base_url, "social-author")
    fan, fan_diag = register_and_login(args.api_base_url, "social-fan")
    checker.record(
        "users_registered",
        author is not None and fan is not None,
        {"author": author_diag, "fan": fan_diag},
    )
    if author is None or fan is None:
        return checker.finish()

    author_id, author_token = author
    fan_id, fan_token = fan

    note_id = publish_note(args.api_base_url, author_token, f"社交验收笔记 {uuid4().hex[:8]}")
    checker.record("note_published", isinstance(note_id, int), {"noteId": note_id})
    if not isinstance(note_id, int):
        return checker.finish()

    try:
        approve_note(args.dsn, note_id)
    except Exception as exc:  # noqa: BLE001 - 直接暴露为检查项，避免后续断言给出误导性结果
        checker.record("note_approved", False, {"error": str(exc)})
        return checker.finish()
    checker.record("note_approved", True, {"noteId": note_id})

    verify_like(args.api_base_url, fan_token, note_id, checker)
    verify_favorite(args.api_base_url, fan_token, note_id, checker)
    verify_comment(args.api_base_url, fan_token, note_id, checker)
    verify_follow(args.api_base_url, fan_token, author_id, fan_id, checker)
    verify_auth_guard(args.api_base_url, note_id, checker)
    return checker.finish()


if __name__ == "__main__":
    raise SystemExit(main())
