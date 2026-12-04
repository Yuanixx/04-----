#!/usr/bin/env python3
"""MinIO 媒体链路验收：真实上传 → 对象存储 → 匿名回放 → 字节一致。

断言的不是「上传接口返回 200」，而是：
1. 后端以 ``APP_STORAGE_TYPE=minio`` 启动（否则本脚本注册/上传阶段就会失败）；
2. 上传确实写入对象存储，而不是本地盘：``--local-root`` 下不得出现该媒体文件；
3. 匿名 ``GET /media/<relativePath>`` 从 MinIO 流式读回，字节与上传内容完全一致，
   且响应带 ``image/png`` 与 ``nosniff``；
4. 安全边界：伪装成 PNG 的脚本被 400 拒绝、匿名上传 401、不存在对象 404。
"""

from __future__ import annotations

import argparse
import base64
import json
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

# 1x1 PNG：魔数正确，能被 image-validation 识别为 image/png。
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

DEFAULT_EMAIL = "minio-smoke@example.com"
DEFAULT_PASSWORD = "minio-smoke-pass-123"
DEFAULT_NICKNAME = "MinIO 冒烟用户"


def request_json(
    method: str,
    url: str,
    payload: dict[str, Any] | None = None,
    token: str | None = None,
) -> tuple[int, Any]:
    """发 JSON 请求并返回 (status, 解包后的响应体)；HTTP 错误也返回状态码。"""
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.load(response)
            return response.status, body.get("data", body)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            return err.code, json.loads(raw)
        except json.JSONDecodeError:
            return err.code, raw


def ensure_user(api_base_url: str, email: str, password: str) -> None:
    """注册冒烟账号；已存在（409）视为成功，保证脚本可重复执行。"""
    status, body = request_json(
        "POST",
        api_base_url + "/api/v1/auth/register",
        payload={"nickname": DEFAULT_NICKNAME, "email": email, "password": password},
    )
    if status in (200, 201, 409):
        return
    raise AssertionError(f"注册媒体冒烟用户失败: HTTP {status} {body}")


def login(api_base_url: str, email: str, password: str) -> tuple[int, str]:
    """登录并返回 (userId, accessToken)。"""
    status, body = request_json(
        "POST",
        api_base_url + "/api/v1/auth/login",
        payload={"email": email, "password": password},
    )
    if status not in (200, 201) or not isinstance(body, dict):
        raise AssertionError(f"登录失败: HTTP {status} {body}")
    token = body.get("accessToken") or body.get("access_token")
    user = body.get("user") or {}
    user_id = body.get("userId") or user.get("id")
    if not isinstance(token, str) or not token:
        raise AssertionError(f"登录响应缺少 accessToken: {body}")
    if user_id is None:
        raise AssertionError(f"登录响应缺少 userId: {body}")
    return int(user_id), token


def build_multipart(
    field: str, filename: str, content_type: str, content: bytes
) -> tuple[str, bytes]:
    """构造单个文件的 multipart/form-data 请求体。"""
    boundary = "----recsys" + uuid.uuid4().hex
    body = bytearray()
    body += f"--{boundary}\r\n".encode("utf-8")
    body += (
        f'Content-Disposition: form-data; name="{field}"; filename="{filename}"\r\n'
    ).encode("utf-8")
    body += f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
    body += content
    body += b"\r\n"
    body += f"--{boundary}--\r\n".encode("utf-8")
    return boundary, bytes(body)


def upload(
    api_base_url: str,
    token: str | None,
    filename: str,
    content_type: str,
    content: bytes,
) -> tuple[int, Any]:
    """上传一张图片，返回 (status, body)。"""
    boundary, body = build_multipart("file", filename, content_type, content)
    headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(
        api_base_url + "/api/v1/media/images",
        data=body,
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.load(response)
            return response.status, payload.get("data", payload)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            return err.code, json.loads(raw)
        except json.JSONDecodeError:
            return err.code, raw


def fetch_media(api_base_url: str, path: str) -> tuple[int, bytes, dict[str, str]]:
    """匿名回放媒体，返回 (status, bytes, headers)。"""
    request = urllib.request.Request(api_base_url + path, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read(), dict(err.headers)


def verify(
    api_base_url: str,
    email: str,
    password: str,
    local_root: Path,
) -> dict[str, Any]:
    """执行完整断言链并返回可直接写进证据的摘要。"""
    ensure_user(api_base_url, email, password)
    user_id, token = login(api_base_url, email, password)

    status, body = upload(api_base_url, token, "tiny.png", "image/png", TINY_PNG)
    if status != 201 or not isinstance(body, dict):
        raise AssertionError(f"上传应返回 201，实际 HTTP {status} {body}")
    url = body.get("url")
    relative_path = body.get("relativePath")
    if not isinstance(url, str) or not isinstance(relative_path, str):
        raise AssertionError(f"上传响应缺少 url/relativePath: {body}")
    if not relative_path.endswith(".png"):
        raise AssertionError(f"媒体 key 扩展名应为 .png: {relative_path}")

    # 证明写的是对象存储而不是本地盘：本地根目录下不应出现同一个 key。
    local_file = local_root / relative_path
    if local_file.exists():
        raise AssertionError(f"媒体落在了本地盘: {local_file}（APP_STORAGE_TYPE 未生效？）")

    status, content, headers = fetch_media(api_base_url, url)
    if status != 200:
        raise AssertionError(f"匿名回放应返回 200，实际 HTTP {status}")
    if content != TINY_PNG:
        raise AssertionError(
            f"回放字节与上传不一致: 上传 {len(TINY_PNG)}B，回放 {len(content)}B"
        )
    normalized_headers = {key.lower(): value for key, value in headers.items()}
    content_type = normalized_headers.get("content-type", "")
    if "image/png" not in content_type:
        raise AssertionError(f"回放 Content-Type 应为 image/png，实际 {content_type!r}")
    if normalized_headers.get("x-content-type-options", "").lower() != "nosniff":
        raise AssertionError("回放缺少 X-Content-Type-Options: nosniff")

    # 安全边界：脚本伪装成 PNG 必须被魔数校验拒绝。
    status, body = upload(
        api_base_url, token, "evil.png", "image/png", b"<script>alert(1)</script>"
    )
    if status != 400:
        raise AssertionError(f"伪装 PNG 应返回 400，实际 HTTP {status} {body}")

    # 匿名上传必须 401。
    status, body = upload(api_base_url, None, "tiny.png", "image/png", TINY_PNG)
    if status != 401:
        raise AssertionError(f"匿名上传应返回 401，实际 HTTP {status} {body}")

    # 不存在的对象必须 404，且不能因为路径穿越读到任意文件。
    status, _, _ = fetch_media(api_base_url, "/media/2000/01/01/not-exist.png")
    if status != 404:
        raise AssertionError(f"不存在媒体应返回 404，实际 HTTP {status}")
    status, _, _ = fetch_media(api_base_url, "/media/%2e%2e/package.json")
    if status not in (400, 404):
        raise AssertionError(f"路径穿越应被拒绝，实际 HTTP {status}")

    return {
        "userId": user_id,
        "relativePath": relative_path,
        "url": url,
        "bytes": len(content),
        "localFileAbsent": True,
        "rejectedDisguisedUpload": 400,
        "anonymousUpload": 401,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="MinIO 媒体链路验收")
    parser.add_argument("--api-base-url", required=True)
    parser.add_argument("--email", default=DEFAULT_EMAIL)
    parser.add_argument("--password", default=DEFAULT_PASSWORD)
    parser.add_argument(
        "--local-root",
        default="backend/ts-app/data/media",
        help="本地存储根目录；上传的 key 不应出现在这里，用于证明写入的是对象存储",
    )
    args = parser.parse_args()

    summary = verify(
        args.api_base_url.rstrip("/"),
        args.email,
        args.password,
        Path(args.local_root),
    )
    print("MinIO 媒体链路验收通过: " + json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
