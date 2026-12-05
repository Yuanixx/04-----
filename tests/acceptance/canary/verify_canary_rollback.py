#!/usr/bin/env python3
"""canary 自动回滚的真实联调验收：指标劣化 → 写 Redis → 后端分桶真的退回对照组。

为什么必须联调：`canary_rollback.py` 的单测只证明决策与写入调用正确，
不能证明「写进去的 traffic=0 会让后端分桶真的全部回到 control」。
这里用真实 Redis + 真实后端分桶端点走完整闭环：

a. 建实验 traffic=100、variants=control,candidate，并找到确实落在 candidate 的用户；
b. 用一份劣化指标调用脚本 --apply，脚本把 traffic 置 0 并写审计；
c. 同一批用户重新查分桶，必须全部回到 control；
d. 管理端列表里能看到 traffic=0 与回滚原因（可审计，不是隐式改配置）。

运行前提：
1. PostgreSQL/Redis 已启动，后端以默认配置运行（8082）；
2. 存在 role=ADMIN 的账号（CI 由工作流把注册用户提升为 ADMIN）；
3. 本地有 `redis` Python 包（脚本内部会延迟导入）。

命令示例：
    python tests/acceptance/canary/verify_canary_rollback.py \
        --admin-email admin@example.com --admin-password admin-pass-123
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_API_BASE_URL = "http://localhost:8082"
DEFAULT_REDIS_URL = "redis://127.0.0.1:6379/0"
# 仓库根：本文件在 tests/acceptance/canary/ 下，parents[3] 即根目录。
REPO_ROOT = Path(__file__).resolve().parents[3]
CANARY_SCRIPT = REPO_ROOT / "ml" / "scripts" / "canary_rollback.py"
# 探测用户的区间：只需找到少量落在 candidate 的用户即可证明回滚改变了分桶。
USER_ID_PROBE = range(1, 41)


def http_json(
    url: str,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    token: str | None = None,
    timeout: float = 10.0,
) -> tuple[int, Any]:
    """发送 JSON 请求并返回 (状态码, 解析后的 JSON)；非 JSON 响应返回 None。"""
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, _parse(response.read())
    except urllib.error.HTTPError as exc:
        return exc.code, _parse(exc.read())


def _parse(raw: bytes) -> Any:
    """尽力解析 JSON；空体或非 JSON 返回 None。"""
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None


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


def create_experiment(api_base: str, token: str) -> str | None:
    """创建一个 100% 流量、control/candidate 两组各半的实验，返回实验 ID。"""
    status, payload = http_json(
        f"{api_base}/api/v1/admin/ab/experiment",
        method="POST",
        body={
            "layer": "canary-acceptance",
            "traffic": 100,
            "variants": "control,candidate",
            "description": "canary rollback acceptance",
        },
        token=token,
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    return data if status in (200, 201) and isinstance(data, str) else None


def assign(api_base: str, token: str, experiment: str, user_id: int) -> str | None:
    """查询某用户在实验中的分桶结果；失败返回 None。"""
    status, payload = http_json(
        f"{api_base}/api/v1/admin/ab/experiments/{experiment}/assign?userId={user_id}",
        token=token,
    )
    data = payload.get("data") if isinstance(payload, dict) else None
    return data if status == 200 and isinstance(data, str) else None


def list_experiments(api_base: str, token: str) -> list[dict[str, Any]]:
    """列出全部实验，用于读回 traffic 与回滚原因（审计可见性）。"""
    status, payload = http_json(f"{api_base}/api/v1/admin/ab/experiments", token=token)
    data = payload.get("data") if isinstance(payload, dict) else None
    if status != 200 or not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def run_rollback_script(redis_url: str, experiment: str, metrics_path: str) -> tuple[int, str]:
    """以子进程方式执行回滚脚本（--apply），返回 (退出码, stdout)。"""
    completed = subprocess.run(
        [
            sys.executable,
            str(CANARY_SCRIPT),
            "--metrics",
            metrics_path,
            "--experiment",
            experiment,
            "--redis-url",
            redis_url,
            "--apply",
        ],
        capture_output=True,
        timeout=120,
        check=False,
    )
    stdout = completed.stdout.decode("utf-8", "replace")
    if completed.returncode not in (0, 3):
        print(completed.stderr.decode("utf-8", "replace")[-800:], file=sys.stderr)
    return completed.returncode, stdout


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


def main() -> int:
    """执行四步闭环验收；任何一步不成立都以非零退出码结束。"""
    parser = argparse.ArgumentParser(description="canary 自动回滚联调验收")
    parser.add_argument("--api-base-url", default=DEFAULT_API_BASE_URL)
    parser.add_argument("--redis-url", default=DEFAULT_REDIS_URL)
    parser.add_argument(
        "--admin-email",
        default="admin@example.com",
        help="ADMIN 账号邮箱（公共注册只能拿到 USER，需由工作流提升）",
    )
    parser.add_argument("--admin-password", default="admin-pass-123")
    args = parser.parse_args()

    checker = Checker()
    token = login(args.api_base_url, args.admin_email, args.admin_password)
    checker.record("admin_login", token is not None, {"token": bool(token)})
    if token is None:
        return checker.finish()

    experiment = create_experiment(args.api_base_url, token)
    checker.record("create_experiment", experiment is not None, {"experiment": experiment})
    if experiment is None:
        return checker.finish()

    # 步骤 a：确认实验真的把部分用户分到 candidate，否则回滚前后的对比没有意义。
    before = {uid: assign(args.api_base_url, token, experiment, uid) for uid in USER_ID_PROBE}
    candidate_users = [uid for uid, variant in before.items() if variant == "candidate"]
    unresolved_before = [uid for uid, variant in before.items() if variant is None]
    checker.record(
        "candidate_bucket_present",
        len(candidate_users) > 0 and not unresolved_before,
        {
            "candidateUsers": candidate_users[:10],
            "total": len(candidate_users),
            # 分桶查询本身失败时不能当成「没进 candidate」，必须单独暴露。
            "unresolved": unresolved_before[:10],
        },
    )
    if not candidate_users or unresolved_before:
        return checker.finish()

    # 步骤 b：构造明确劣化的指标（CTR 4.0% → 3.0%，大样本下必然显著）并执行回滚。
    metrics = {
        "buckets": {
            "control": {"exposures": 40000, "clicks": 1600, "dwellMsAvg": 3200, "likeRate": 0.03},
            "candidate": {"exposures": 40000, "clicks": 1200, "dwellMsAvg": 3000, "likeRate": 0.024},
        }
    }
    with tempfile.NamedTemporaryFile(
        "w", suffix=".json", delete=False, encoding="utf-8"
    ) as handle:
        json.dump(metrics, handle)
        metrics_path = handle.name
    code, stdout = run_rollback_script(args.redis_url, experiment, metrics_path)
    # 退出码 3 = 判定回滚（--apply 时已执行），这是本用例的预期结果。
    checker.record(
        "rollback_applied",
        code == 3 and '"action": "rollback"' in stdout,
        {"exitCode": code, "stdout": stdout[-400:]},
    )

    # 步骤 c：同一批用户重新查分桶，必须全部明确返回 control。
    after = {uid: assign(args.api_base_url, token, experiment, uid) for uid in USER_ID_PROBE}
    unresolved = [uid for uid, variant in after.items() if variant is None]
    leaked = [uid for uid, variant in after.items() if variant not in (None, "control")]
    # 空响应不能算通过：必须每个用户都拿到明确的 control 才算流量真的收回。
    checker.record(
        "traffic_fully_reverted",
        len(leaked) == 0 and len(unresolved) == 0,
        {
            "nonControlUsers": leaked[:10],
            "unresolved": unresolved[:10],
            "checked": len(after),
        },
    )

    # 步骤 d：管理端能读回 traffic=0 与回滚原因，回滚不是隐式改配置。
    listed = next(
        (item for item in list_experiments(args.api_base_url, token) if item.get("id") == experiment),
        None,
    )
    checker.record(
        "rollback_is_auditable",
        listed is not None
        and str(listed.get("traffic")) == "0"
        and bool(str(listed.get("rollback_reason") or "").strip()),
        {
            "traffic": (listed or {}).get("traffic"),
            "rollbackReason": (listed or {}).get("rollback_reason"),
        },
    )
    return checker.finish()


if __name__ == "__main__":
    raise SystemExit(main())
