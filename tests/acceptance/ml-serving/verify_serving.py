#!/usr/bin/env python3
"""模型 Serving 容器的黑盒 HTTP 契约检查。

被测对象：已启动的 serving 容器进程（HTTP 面）；不读取进程内对象，
也不评价模型离线质量，只证明容器对外满足请求/响应契约。

体系位置：ML serving 验收层（tests/acceptance），是部署流水线的最后
一道门禁，通过即认为该容器可接入推荐网关。

依赖与 mock 边界：零 mock——仅用标准库 urllib 直连真实端口，不依赖
第三方包，可在任意具备 Python 的宿主机上独立运行。

关键设计决策：先等健康再验业务，避免容器冷启动造成误报；断言失败
抛出 AssertionError 并携带完整响应体，便于从 CI 日志直接定位。

验收步骤序列：
1. 轮询 /health 直到有响应或超时（覆盖容器启动窗口）；
2. 校验健康载荷：状态、coarse 加载、50/500 维声明、可选版本门禁；
3. POST 两条 50 维样本到 /v1/predict/coarse，验证批量回包与概率范围；
4. POST 49 维坏样本，断言 400（维度校验不可绕过）；
5. --require-fine 时对 /v1/predict/fine 做成功/坏维两组对称检查；
6. 汇总 JSON 打印到 stdout，作为流水线留存证据。
"""

from __future__ import annotations

import argparse
import json
import time
import urllib.error
import urllib.request
from typing import Any


def request(
    base_url: str, path: str, body: dict[str, Any] | None = None
) -> tuple[int, dict[str, Any]]:
    """发送 JSON 请求并返回状态码/响应体，HTTP 错误也转换为结构化结果。

    Args:
        base_url: 服务根地址，末尾多余 ``/`` 去除后再拼接路径。
        path: 以 ``/`` 开头的接口路径。
        body: 可选 JSON 请求体；None 表示无体请求。

    Returns:
        tuple[int, dict]: (HTTP 状态码, 已解析的 JSON 响应体)。

    Note:
        urllib 对 4xx/5xx 抛 HTTPError，这里就地转成普通返回值，让调用方
        能用统一的 ``assert status == ...`` 表达契约；错误体若不是 JSON
        （如网关裸文本错误页），降级为占位 dict 而不是让脚本崩溃。
    """
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as exc:
        # 4xx/5xx 是合法契约观测点（如坏维度 400），必须当数据不当异常。
        try:
            return exc.code, json.loads(exc.read())
        except (json.JSONDecodeError, OSError):
            # 错误体非 JSON 时保留状态码即可：多数断言只关心 status。
            return exc.code, {"raw": "non-json error body"}


def wait_for_health(base_url: str, timeout: float) -> tuple[int, dict[str, Any]]:
    """轮询健康端点直到响应或超时，覆盖启动期间的连接失败。

    Args:
        base_url: 服务根地址。
        timeout: 总预算秒数，必须覆盖容器拉起 + 模型权重的全部加载耗时。

    Returns:
        tuple[int, dict]: 健康端点的 (状态码, JSON 体)。

    Raises:
        RuntimeError: 超时仍未拿到任何 HTTP 响应；消息附带最后一次底层
            异常，用于区分"端口未监听"与"返回非 JSON"两类故障。

    Note:
        超时语义：deadline 基于 time.monotonic，不受系统时钟跳变影响；
        连接被拒/单次超时/半截 JSON 都视为"尚未就绪"而静默重试；
        一旦拿到 HTTP 响应（含 4xx/5xx）立即返回，交由上层断言裁决。
    """
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            return request(base_url, "/health")
        except (OSError, TimeoutError, json.JSONDecodeError) as exc:
            # 启动窗口内的典型失败：端口未监听(OSError)、单次请求超时、
            # 进程刚起时的半截响应；记录现场后退避 250ms 再试。
            last_error = exc
            time.sleep(0.25)
    raise RuntimeError(f"serving health did not respond in {timeout}s: {last_error}")


def verify(
    base_url: str,
    expected_version: str | None,
    timeout: float,
    require_fine: bool = False,
) -> dict[str, Any]:
    """按固定顺序执行黑盒验收：健康 -> coarse 正/反 -> (可选) fine 正/反。

    Args:
        base_url: 服务根地址。
        expected_version: 期望的 coarse 模型版本；None 表示跳过版本门禁。
        timeout: 健康检查总预算秒数，透传给 wait_for_health。
        require_fine: 是否强制验收 fine(DCN-V2) 链路；coarse-only 灰度
            部署时传 False，此时 fine 相关断言整体跳过。

    Returns:
        dict: 汇总结果；同一份 JSON 也已打印到 stdout 作为验收证据。
    """
    health_status, health = wait_for_health(base_url, timeout)
    # 健康端点必须 200：进程活着但自检失败，直接判整体验收不合格。
    assert health_status == 200, health
    # degraded 是合法稳态（coarse 可用、fine 未挂载的灰度形态），
    # 但不允许 unknown/offline 等未知状态混入。
    assert health["status"] in {"degraded", "healthy"}, health
    # coarse 是推荐主链路最低要求：任何部署形态都必须加载完成。
    assert health["coarse_model_loaded"] is True, health
    # 特征维度是 serving 与训练特征管线的硬合同：50(coarse)/500(fine)
    # 任一漂移都意味着线上特征构造与模型输入错位。
    assert health["feature_dim"]["coarse"] == 50, health
    assert health["feature_dim"]["fine"] == 500, health
    if expected_version is not None:
        # 版本门禁：防"容器换了、权重还是旧的"这类发布事故。
        assert health["model_version"]["coarse"] == expected_version, health
    if require_fine:
        # 要求 fine 时必须是完整态 healthy：degraded 不再是合法终态。
        assert health["status"] == "healthy", health
        assert health["fine_model_loaded"] is True, health

    # 两条常量样本（全 0 / 全 1）覆盖概率区间两端；批量 2 同时验证
    # 批处理维度不被吞掉，是比单样本更强的 shape 证据。
    score_status, score = request(
        base_url,
        "/v1/predict/coarse",
        {"features": [[0.0] * 50, [1.0] * 50]},
    )
    assert score_status == 200, score
    # 回显 feature_dim：确认服务按请求实际校验的维度作答，而非固定文案。
    assert score["feature_dim"] == 50, score
    assert len(score["scores"]) == 2, score
    # 输出必须是 [0,1] 概率：下游按 CTR 语义排序消费，越界即契约破坏。
    assert all(0.0 <= value <= 1.0 for value in score["scores"]), score

    # 差一维(49)样本必须 400：守护"严格维度校验"这一安全边界，
    # 防止服务静默 pad/截断导致线上特征错位却无任何告警。
    bad_status, bad = request(
        base_url,
        "/v1/predict/coarse",
        {"features": [[0.0] * 49]},
    )
    assert bad_status == 400, bad

    fine_result = None
    if require_fine:
        # fine 端点与 coarse 对称：同样双样本正常预测 + 差一维拒绝，
        # 保证两条推理链路的安全语义一致。
        fine_status, fine = request(
            base_url,
            "/v1/predict/fine",
            {"features": [[0.0] * 500, [1.0] * 500]},
        )
        assert fine_status == 200, fine
        assert fine["feature_dim"] == 500, fine
        # 六个任务头逐一验证：每个目标都要给出与批量等长的概率向量；
        # 缺任何一个任务头，多任务排序会静默退化而无报错。
        for task in ("ctr", "like", "collect", "dwell", "comment", "share"):
            assert len(fine[task]) == 2, fine
            assert all(0.0 <= value <= 1.0 for value in fine[task]), fine

        bad_fine_status, bad_fine = request(
            base_url,
            "/v1/predict/fine",
            {"features": [[0.0] * 499]},
        )
        assert bad_fine_status == 400, bad_fine
        # 只提炼关键字段进汇总：完整 fine 响应体过大，不适合进验收证据。
        fine_result = {
            "model_version": fine["model_version"],
            "bad_dimension_status": bad_fine_status,
        }

    # 汇总为可序列化证据：sort_keys 保证多次运行的日志可直接 diff，
    # stdout JSON 由流水线采集存档，作为本次验收通过的凭据。
    result = {
        "health": health,
        "scores": score["scores"],
        "bad_dimension_status": bad_status,
        "fine": fine_result,
    }
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return result


def main() -> None:
    """解析参数并执行黑盒验证，断言失败时以异常退出。

    CLI 参数语义：
        --base-url 目标地址，默认本机 8000（容器端口映射后的入口）。
        --expected-version 发布门禁的期望版本号，缺省跳过版本比对。
        --timeout 健康等待总预算，默认 60s：经验上足以覆盖容器冷启动
            加载 coarse 权重的最慢情形。
        --require-fine 本次部署包含 DCN-V2 fine 模型时开启，
            追加 fine 端点验收。

    未捕获的 AssertionError 使进程以非零码退出，即流水线失败信号。
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--expected-version")
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument(
        "--require-fine",
        action="store_true",
        help="require a loaded DCN-V2 model and verify the fine endpoint",
    )
    args = parser.parse_args()
    verify(args.base_url, args.expected_version, args.timeout, args.require_fine)


if __name__ == "__main__":
    main()
