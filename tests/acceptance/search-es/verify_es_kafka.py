#!/usr/bin/env python3
"""搜索索引消费链路（Kafka -> recsys-search -> PostgreSQL -> Elasticsearch）的真实联调验收。

与 verify_es.py 的分工：verify_es.py 只验「读路径」——直接往 ES 写快照，再断言 HTTP 搜索能查到、
删除后查不到；本脚本验「写路径」——事件必须经真实 broker 投递、由后端消费者落索引，
不碰 ES 也造不出索引结果。

运行前提：
1. PostgreSQL / Redis / Elasticsearch / Kafka 已由 infra/docker 的 compose 启动；
2. 后端以 APP_ELASTICSEARCH_ENABLED=true 启动，且 SPRING_KAFKA_BOOTSTRAP_SERVERS 指向该 broker；
3. 已存在一个 role=ADMIN 的账号（公共注册只能拿到 USER，CI 里由工作流把注册用户提升为 ADMIN）。

命令示例（本机）：
    python tests/acceptance/search-es/verify_es_kafka.py \
        --admin-email admin@example.com --admin-password admin-pass-123

命令示例（CI：容器里没有暴露到宿主机的 kafka 客户端，走 compose exec）：
    python tests/acceptance/search-es/verify_es_kafka.py \
        --admin-email admin@example.com --admin-password admin-pass-123 \
        --kafka-cli "docker compose -f infra/docker/docker-compose.yml -p recsys-search-ci exec -T kafka"

检查项（全部通过才退出 0，输出 {checks:[{name,passed,detail}], passed}）：
a. admin_login：ADMIN 账号登录拿 access token；
b. pending_note_not_indexed：新笔记初始 PENDING，只发了 note_created，观察窗口内 ES 不得出现该文档；
c. approve_indexes_via_kafka：管理端置 APPROVED 只写库 + 写 outbox 事件，由 relay 投递，
   索引必须由消费者建立（ES 文档出现且 status=APPROVED、likeCount 为数字）；
d. reject_removes_from_index：置 REJECTED 后消费者必须驱逐该文档；
e. malformed_event_lands_in_dlq：往 note_created 投一条坏 JSON，search_index_dlq 必须出现
   带 originalTopic/originalMessage/error 的信封（证明消费端 ack 前先持久化死信）；
f. dlq_replay_after_poison_indexes：先投毒丸再投一条合法 DLQ 信封，ES 文档必须被重放补回——
   既证明重放复用原处理逻辑，也证明毒丸消息没有阻塞 DLQ 分区（否则后续消息永远饿死）；
g. poison_event_parked：同一条毒丸消息必须离开 DLQ 分区、停放到 search_index_dlq_parked
   （终态失败首次重放即停放，瞬时失败重试到上限才停放；对应 SearchIndexHandler 的
   PermanentSearchEventError / MAX_REPLAY_ATTEMPTS / DLQ_PARKED_TOPIC）。
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable
from uuid import uuid4

DEFAULT_API_BASE_URL = "http://localhost:8082"
DEFAULT_ES_URL = "http://localhost:9200"
# 容器内客户端连 broker 用 localhost:9092（compose 里 PLAINTEXT_HOST 监听器就绑在 9092）。
DEFAULT_BOOTSTRAP_SERVER = "localhost:9092"

NOTE_INDEX = "notes"
DLQ_TOPIC = "search_index_dlq"
DLQ_PARKED_TOPIC = "search_index_dlq_parked"
# 与 SearchIndexHandler.MAX_REPLAY_ATTEMPTS 对齐的契约值：超过即为停放。
MAX_REPLAY_ATTEMPTS = 3


def http_json(
    url: str,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, Any] | None]:
    """发送 JSON 请求，返回 (状态码, 解析后的 JSON)；非 JSON 响应体返回 None。"""
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, _parse_json(raw)
    except urllib.error.HTTPError as exc:
        return exc.code, _parse_json(exc.read())


def _parse_json(raw: bytes) -> dict[str, Any] | None:
    """尽力解析 JSON；空体或非 JSON 一律返回 None，交给调用方按状态码判定。"""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def wait_until(
    predicate: Callable[[], bool],
    timeout: float,
    interval: float = 1.0,
    desc: str = "condition",
) -> bool:
    """轮询直到谓词成立或超时；谓词内部异常按不成立处理并记录最后一次错误。"""
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return True
        except Exception as exc:  # noqa: BLE001 - 轮询期任何网络/解析错误都算未命中
            last_error = exc
        time.sleep(interval)
    print(f"wait_until timed out: {desc} ({last_error})", file=sys.stderr)
    return False


class Checker:
    """收集检查结果，最后统一输出 JSON 并按全通过与否设置退出码。"""

    def __init__(self) -> None:
        self.checks: list[dict[str, Any]] = []

    def record(self, name: str, passed: bool, detail: Any) -> None:
        self.checks.append({"name": name, "passed": passed, "detail": detail})

    def finish(self) -> int:
        all_passed = all(check["passed"] for check in self.checks)
        print(json.dumps({"checks": self.checks, "passed": all_passed}, ensure_ascii=False))
        if all_passed:
            summary = {
                check["name"]: check["detail"] for check in self.checks
            }
            print(
                "搜索索引 Kafka 链路验收通过: "
                + json.dumps(summary, ensure_ascii=False)
            )
        return 0 if all_passed else 1


class KafkaCli:
    """通过 Kafka 自带命令行工具收发消息。

    CI 里 broker 跑在容器内、宿主机没有 Kafka 客户端，因此前缀命令可传
    `docker compose ... exec -T kafka`；本机装好 Kafka CLI 时前缀留空即可。
    """

    def __init__(self, prefix: str, bootstrap: str) -> None:
        self.prefix = shlex.split(prefix) if prefix.strip() else []
        self.bootstrap = bootstrap

    def produce(self, topic: str, payload: str) -> None:
        """投递一条消息；消息体不得含换行（console producer 按行切分消息）。"""
        if "\n" in payload or "\r" in payload:
            raise ValueError("kafka payload must not contain newlines")
        command = [
            *self.prefix,
            "kafka-console-producer",
            "--bootstrap-server",
            self.bootstrap,
            "--topic",
            topic,
        ]
        completed = subprocess.run(
            command,
            input=payload.encode("utf-8") + b"\n",
            capture_output=True,
            timeout=120,
            check=False,
        )
        if completed.returncode != 0:
            raise RuntimeError(
                "kafka-console-producer failed: "
                + completed.stderr.decode("utf-8", "replace")[-400:]
            )

    def consume(self, topic: str, max_messages: int = 200, idle_ms: int = 8000) -> list[str]:
        """从最早位置读取 topic 内至多 max_messages 条消息，空闲 idle_ms 后退出。

        不指定消费组：每次调用都从最早位置重读，等价于“查看当前 topic 全量内容”，
        不会推进 recsys-search 消费组的位移。idle_ms 必须留够 JVM 启动 + 首次拉取的
        时间，否则会读到空列表而误判消息不存在。
        """
        command = [
            *self.prefix,
            "kafka-console-consumer",
            "--bootstrap-server",
            self.bootstrap,
            "--topic",
            topic,
            "--from-beginning",
            "--max-messages",
            str(max_messages),
            "--timeout-ms",
            str(idle_ms),
        ]
        completed = subprocess.run(
            command,
            capture_output=True,
            timeout=180,
            check=False,
        )
        # 读满 max_messages 或空闲超时都会退出，returncode 不可作为成功判据；
        # 但 stderr 必须保留：连不上 broker / topic 不存在时只有它能说明原因。
        text = completed.stdout.decode("utf-8", "replace")
        lines = [line for line in text.splitlines() if line.strip()]
        if not lines:
            detail = completed.stderr.decode("utf-8", "replace").strip()
            if detail:
                print(f"kafka-console-consumer[{topic}] empty: {detail[-300:]}", file=sys.stderr)
        return lines

    def envelopes(self, topic: str, idle_ms: int = 8000) -> list[dict[str, Any]]:
        """把 topic 内容解析成 JSON 信封列表，非 JSON 行丢弃。"""
        parsed: list[dict[str, Any]] = []
        for line in self.consume(topic, idle_ms=idle_ms):
            try:
                value = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(value, dict):
                parsed.append(value)
        return parsed


def es_get_doc(es_url: str, note_id: int) -> tuple[int, dict[str, Any] | None]:
    """按 _id 读取索引文档；不存在返回 404 + None。"""
    status, payload = http_json(f"{es_url}/{NOTE_INDEX}/_doc/{note_id}")
    source = payload.get("_source") if isinstance(payload, dict) else None
    return status, source if isinstance(source, dict) else None


def es_delete_doc(es_url: str, note_id: int) -> int:
    """直接删除索引文档（用于制造“索引写丢了”的前置条件，重放必须把它补回来）。"""
    status, _ = http_json(f"{es_url}/{NOTE_INDEX}/_doc/{note_id}", method="DELETE")
    return status


def register_and_login(api_base: str, prefix: str) -> str | None:
    """注册一个普通用户并登录，返回 access token。"""
    email = f"{prefix}@example.com"
    password = "accept-pass-123"
    status, _ = http_json(
        f"{api_base}/api/v1/auth/register",
        method="POST",
        body={"nickname": prefix, "email": email, "password": password},
    )
    if status not in (200, 201):
        return None
    return login(api_base, email, password)


def login(api_base: str, email: str, password: str) -> str | None:
    """用既有账号登录，返回 access token。"""
    status, payload = http_json(
        f"{api_base}/api/v1/auth/login",
        method="POST",
        body={"email": email, "password": password},
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    token = data.get("accessToken") if isinstance(data, dict) else None
    return token if isinstance(token, str) and token else None


def publish_note(api_base: str, token: str, title: str, content: str) -> int | None:
    """发布笔记（初始状态 PENDING），返回 noteId。"""
    status, payload = http_json(
        f"{api_base}/api/v1/notes",
        method="POST",
        body={
            "title": title,
            "content": content,
            "visibility": "PUBLIC",
            "tags": ["es-kafka"],
        },
        token=token,
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    note_id = data.get("id") if isinstance(data, dict) else None
    if status in (200, 201) and isinstance(note_id, int) and note_id > 0:
        return note_id
    return None


def set_note_status(api_base: str, token: str, note_id: int, status: str) -> int:
    """管理端改笔记状态；该端点只写库，事件由事务性 outbox + relay 投递，不直接碰 ES。"""
    code, _ = http_json(
        f"{api_base}/api/v1/admin/notes/{note_id}/status",
        method="POST",
        body={"status": status},
        token=token,
    )
    return code


def find_envelope(
    envelopes: list[dict[str, Any]], original_message: str
) -> dict[str, Any] | None:
    """在信封列表里找到 originalMessage 完全匹配的那条（同一毒丸会有多次重投入队）。"""
    for envelope in envelopes:
        if envelope.get("originalMessage") == original_message:
            return envelope
    return None


def verify(args: argparse.Namespace) -> int:
    """执行 Kafka -> 消费者 -> ES 全链路与 DLQ 重放/停放检查。"""
    checker = Checker()
    api_base = args.api_base_url
    es_url = args.es_url
    kafka = KafkaCli(args.kafka_cli, args.bootstrap_server)
    prefix = f"es-kafka-{uuid4().hex[:8]}"

    # a. ADMIN 登录：审核端点受 @Roles('ADMIN') 保护，普通注册账号拿不到该权限。
    admin_token = login(api_base, args.admin_email, args.admin_password)
    checker.record(
        "admin_login",
        admin_token is not None,
        {"email": args.admin_email, "has_access_token": admin_token is not None},
    )
    if admin_token is None:
        for name in (
            "pending_note_not_indexed",
            "approve_indexes_via_kafka",
            "reject_removes_from_index",
            "malformed_event_lands_in_dlq",
            "dlq_replay_after_poison_indexes",
            "poison_event_parked",
        ):
            checker.record(name, False, {"detail": "skipped: admin login failed"})
        return checker.finish()

    # b. 普通用户发布笔记：只产生 note_created，PENDING 不允许进索引。
    user_token = register_and_login(api_base, prefix)
    note_a = (
        publish_note(api_base, user_token, f"{prefix} note A", f"content A {prefix}")
        if user_token
        else None
    )
    checker.record(
        "publish_note",
        note_a is not None,
        {"note_id": note_a, "has_user_token": user_token is not None},
    )
    if note_a is None:
        for name in (
            "pending_note_not_indexed",
            "approve_indexes_via_kafka",
            "reject_removes_from_index",
            "malformed_event_lands_in_dlq",
            "dlq_replay_after_poison_indexes",
            "poison_event_parked",
        ):
            checker.record(name, False, {"detail": "skipped: publish failed"})
        return checker.finish()

    # 观察窗口内不能出现文档：note_created 已投递，但消费者必须按 APPROVED+PUBLIC 过滤掉。
    deadline = time.monotonic() + args.window
    appeared = False
    seen_doc: dict[str, Any] | None = None
    while time.monotonic() < deadline:
        status, source = es_get_doc(es_url, note_a)
        if status == 200 and source is not None:
            appeared = True
            seen_doc = source
            break
        time.sleep(1.0)
    checker.record(
        "pending_note_not_indexed",
        not appeared,
        {"note_id": note_a, "indexed": appeared, "source": seen_doc},
    )

    # c. 管理端置 APPROVED：只写库 + 发 note_status_changed，索引必须由消费者补上。
    approve_code = set_note_status(api_base, admin_token, note_a, "APPROVED")

    def approved_indexed() -> bool:
        status, source = es_get_doc(es_url, note_a)
        return status == 200 and source is not None and source.get("status") == "APPROVED"

    indexed = wait_until(approved_indexed, args.timeout, 1.0, "note A indexed via kafka")
    _, doc_a = es_get_doc(es_url, note_a)
    like_count = doc_a.get("likeCount") if doc_a else None
    checker.record(
        "approve_indexes_via_kafka",
        indexed
        and isinstance(like_count, (int, float))
        and not isinstance(like_count, bool),
        {
            "approve_status": approve_code,
            "indexed": indexed,
            "source": doc_a,
        },
    )

    # d. 置 REJECTED：消费者必须删除索引文档，否则被驳回内容仍可被搜索到。
    reject_code = set_note_status(api_base, admin_token, note_a, "REJECTED")

    def rejected_removed() -> bool:
        status, _ = es_get_doc(es_url, note_a)
        return status == 404

    removed = wait_until(rejected_removed, args.timeout, 1.0, "note A evicted via kafka")
    checker.record(
        "reject_removes_from_index",
        removed,
        {"reject_status": reject_code, "evicted": removed, "note_id": note_a},
    )

    # e. 坏事件：投一条无法解析的 note_created，必须落进 search_index_dlq 而不是被静默丢弃。
    poison_created = f'{{"noteId": "{prefix}'
    kafka.produce("note_created", poison_created)

    def poison_in_dlq() -> bool:
        return (
            find_envelope(kafka.envelopes(DLQ_TOPIC), poison_created) is not None
        )

    dead_lettered = wait_until(poison_in_dlq, args.timeout, 1.0, "poison in search_index_dlq")
    dead_letter = find_envelope(kafka.envelopes(DLQ_TOPIC), poison_created)
    checker.record(
        "malformed_event_lands_in_dlq",
        dead_lettered
        and isinstance(dead_letter, dict)
        and dead_letter.get("originalTopic") == "note_created"
        and bool(dead_letter.get("error")),
        {"envelope": dead_letter, "payload": poison_created},
    )

    # f. 重放：再发一条笔记并审核通过，删掉 ES 文档制造“索引丢失”，
    #    然后用合法 DLQ 信封重放补回。毒丸消息此时正在 DLQ 里重试，
    #    本项通过即证明它没有阻塞分区（旧实现里毒丸会让后续重放永远饿死）。
    note_b = publish_note(api_base, user_token, f"{prefix} note B", f"content B {prefix}")
    replay_ok = False
    replay_detail: dict[str, Any] = {"note_id": note_b}
    if note_b is None:
        replay_detail["detail"] = "skipped: publish note B failed"
    else:
        set_note_status(api_base, admin_token, note_b, "APPROVED")

        def note_b_indexed() -> bool:
            status, source = es_get_doc(es_url, note_b)
            return status == 200 and source is not None

        indexed_b = wait_until(note_b_indexed, args.timeout, 1.0, "note B indexed")
        delete_code = es_delete_doc(es_url, note_b) if indexed_b else 0
        kafka.produce(
            DLQ_TOPIC,
            json.dumps(
                {
                    "originalTopic": "note_created",
                    "originalMessage": json.dumps({"noteId": note_b}),
                    "replayAttempts": 0,
                    "error": "simulated index loss",
                    "timestamp": int(time.time() * 1000),
                    "parked": False,
                }
            ),
        )
        replay_ok = wait_until(note_b_indexed, args.timeout, 1.0, "replay restored note B")
        replay_detail.update(
            {
                "indexed_before_delete": indexed_b,
                "es_delete_status": delete_code,
                "replayed": replay_ok,
            }
        )
        # 前置条件（先建索引成功、再删掉）必须成立，重放结果才算证据。
        replay_ok = replay_ok and indexed_b and delete_code in (200, 404)
    checker.record("dlq_replay_after_poison_indexes", replay_ok, replay_detail)

    # g. 停放：毒丸消息（报文本身非法，重投不可能成功）必须离开 DLQ 分区，落到 parked topic。
    #    终态失败首次重放即停放，瞬时失败要重试到上限才停放，因此次数只断言落在 1..上限之间。
    def poison_parked() -> bool:
        envelope = find_envelope(kafka.envelopes(DLQ_PARKED_TOPIC), poison_created)
        if envelope is None or envelope.get("parked") is not True:
            return False
        attempts = envelope.get("replayAttempts")
        return isinstance(attempts, int) and 1 <= attempts <= MAX_REPLAY_ATTEMPTS

    parked = wait_until(poison_parked, args.timeout, 1.0, "poison parked")
    parked_envelope = find_envelope(kafka.envelopes(DLQ_PARKED_TOPIC), poison_created)
    checker.record(
        "poison_event_parked",
        parked,
        {
            "envelope": parked_envelope,
            "max_replay_attempts": MAX_REPLAY_ATTEMPTS,
        },
    )

    return checker.finish()


def main() -> None:
    """解析参数并执行验收；全通过退出 0，否则 1。"""
    parser = argparse.ArgumentParser(description="搜索索引 Kafka 消费链路联调验收")
    parser.add_argument(
        "--api-base-url",
        default=os.environ.get("API_BASE_URL", DEFAULT_API_BASE_URL),
    )
    parser.add_argument("--es-url", default=os.environ.get("ES_URL", DEFAULT_ES_URL))
    parser.add_argument(
        "--bootstrap-server",
        default=os.environ.get("KAFKA_BOOTSTRAP", DEFAULT_BOOTSTRAP_SERVER),
        help="容器内 Kafka 客户端使用的 broker 地址",
    )
    parser.add_argument(
        "--kafka-cli",
        default=os.environ.get("KAFKA_CLI_PREFIX", ""),
        help="Kafka 命令行前缀，例如 'docker compose -f infra/docker/docker-compose.yml exec -T kafka'",
    )
    parser.add_argument(
        "--admin-email",
        default=os.environ.get("ADMIN_SMOKE_EMAIL", "admin@example.com"),
    )
    parser.add_argument(
        "--admin-password",
        default=os.environ.get("ADMIN_SMOKE_PASSWORD", ""),
    )
    parser.add_argument("--timeout", type=float, default=90.0, help="单次等待索引结果的上限（秒）")
    parser.add_argument(
        "--window",
        type=float,
        default=8.0,
        help="PENDING 笔记“不得入索引”的观察窗口（秒）",
    )
    args = parser.parse_args()
    if not args.admin_password:
        print("必须提供 --admin-password 或 ADMIN_SMOKE_PASSWORD", file=sys.stderr)
        sys.exit(2)
    sys.exit(verify(args))


if __name__ == "__main__":
    main()
