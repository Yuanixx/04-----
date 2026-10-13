#!/usr/bin/env python3
"""MLflow 3.x 实验追踪与模型注册辅助层。

模块采用惰性初始化：仅导入训练脚本不会访问 tracking server。MLflow 不可用时，本地训练仍可
生成完整契约文件；CI/生产可设置 ``MLFLOW_REQUIRED=true`` 切换为 fail-closed。

Registry 策略保持显式：真实数据成功 run 可成为 ``candidate``，但初始不可晋级；只有离线指标、
Serving 契约和人工批准证据齐全后，显式操作才能移动 ``champion``。标记为
``synthetic_smoke_only`` 的工件永不注册/晋级，并且不使用已废弃的 stage 机制。
"""

from __future__ import annotations

import json
import logging
import os
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Mapping

logger = logging.getLogger(__name__)

MLFLOW_TRACKING_URI = os.environ.get("MLFLOW_TRACKING_URI", "http://localhost:5000")
MLFLOW_REGISTRY_URI = os.environ.get("MLFLOW_REGISTRY_URI", MLFLOW_TRACKING_URI)
MLFLOW_EXPERIMENT = os.environ.get("MLFLOW_EXPERIMENT", "recsys-recommendation")

_TRUE_VALUES = {"1", "true", "yes", "on"}
_mlflow: Any | None = None
_initialization_failed = False


def _env_flag(name: str, default: bool) -> bool:
    """读取布尔环境变量；未设置时返回 default。

    Args:
        name: 环境变量名。
        default: 未设置时的默认值。

    Returns:
        bool: 仅 ``_TRUE_VALUES`` 中的写法（不分大小写）视为真，其余非空值
            视为假——宽松解析避免运维大小写失误静默改变行为。
    """
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in _TRUE_VALUES


def _tracking_enabled() -> bool:
    """判断是否启用 MLflow，默认保持离线可运行。"""
    return _env_flag("MLFLOW_TRACKING_ENABLED", True)


def _required() -> bool:
    """判断追踪故障是否必须 fail-closed。"""
    return _env_flag("MLFLOW_REQUIRED", False)


def _handle_failure(message: str, exc: Exception) -> None:
    """按 required 策略记录并处理追踪异常。

    Args:
        message: 上下文描述，随异常一起抛出或打印。
        exc: 捕获到的底层异常。

    Raises:
        RuntimeError: required 模式下抛出——训练主流程不允许在无追踪时
            继续产出不可溯源的制品。

    Note:
        optional 模式仅打印警告并返回，可选依赖缺失不阻塞本地实验。
    """
    if _required():
        raise RuntimeError(f"{message}: {exc}") from exc
    logger.warning("%s: %s", message, exc)


def _ensure_mlflow() -> Any | None:
    """惰性初始化 MLflow，并记住首次失败以避免每次记录都重复等待连接。

    tracking 被关闭或 optional 模式初始化失败时返回 ``None``；required 模式通过
    ``_handle_failure`` 抛错。初始化只设置 URI/experiment，不主动开始 run。
    """
    global _mlflow, _initialization_failed
    if not _tracking_enabled():
        return None
    if _mlflow is not None:
        return _mlflow
    if _initialization_failed:
        return None

    try:
        # Docker Desktop 中 artifact 代理写入即使 health 已响应也可能需要数秒，故设置
        # 有界超时/重试，既容纳正常延迟又避免训练进程无限挂起。
        os.environ.setdefault("MLFLOW_HTTP_REQUEST_TIMEOUT", "15")
        os.environ.setdefault("MLFLOW_HTTP_REQUEST_MAX_RETRIES", "2")
        os.environ.setdefault("MLFLOW_HTTP_REQUEST_BACKOFF_FACTOR", "1")
        import mlflow

        mlflow.set_tracking_uri(MLFLOW_TRACKING_URI)
        mlflow.set_registry_uri(MLFLOW_REGISTRY_URI)
        mlflow.set_experiment(MLFLOW_EXPERIMENT)
        _mlflow = mlflow
        logger.info(
            "MLflow ready: uri=%s experiment=%s",
            MLFLOW_TRACKING_URI,
            MLFLOW_EXPERIMENT,
        )
        return _mlflow
    except Exception as exc:  # 可选依赖或可选本地服务不可用
        _initialization_failed = True
        _handle_failure("MLflow unavailable; keeping local artifacts only", exc)
        return None


def start_run(
    model_name: str,
    version: str = "local",
    tags: Mapping[str, Any] | None = None,
) -> Any | None:
    """创建带模型名/版本标签的 run；推荐使用 ``tracked_run`` 保证最终关闭。

    optional 模式失败返回 ``None``，required 模式抛错；调用者直接使用本函数时必须自行
    调用 ``end_run``，否则活动 run 会泄漏到后续训练。
    """
    mlflow = _ensure_mlflow()
    if mlflow is None:
        return None
    run_tags = {
        "model_name": model_name,
        "model_version": version,
        "project": "recsys-moment",
    }
    run_tags.update({key: _scalar(value) for key, value in (tags or {}).items()})
    try:
        return mlflow.start_run(run_name=f"{model_name}-{version}", tags=run_tags)
    except Exception as exc:
        _handle_failure("MLflow start_run failed", exc)
        return None


def end_run(status: str = "FINISHED") -> None:
    """结束活动 run；追踪关闭时为空操作。"""
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        _mlflow.end_run(status=status)
    except Exception as exc:
        _handle_failure("MLflow end_run failed", exc)


@contextmanager
def tracked_run(
    model_name: str,
    version: str = "local",
    tags: Mapping[str, Any] | None = None,
) -> Iterator[Any | None]:
    """用上下文管理器包住一次完整训练，确保成功标 FINISHED、异常标 FAILED。

    MLflow 关闭时仍 yield ``None``，不影响本地工件生成；训练异常会在关闭 run 后原样抛出。
    """
    run = start_run(model_name, version, tags=tags)
    try:
        yield run
    except Exception:
        end_run("FAILED")
        raise
    else:
        end_run("FINISHED")


def active_run_id() -> str | None:
    """返回活动 run 标识，不触发不必要的远程初始化。"""
    if _mlflow is None or _mlflow.active_run() is None:
        return None
    return _mlflow.active_run().info.run_id


def set_tags(tags: Mapping[str, Any]) -> None:
    """记录注册标签，值统一转换为可序列化文本。"""
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        _mlflow.set_tags({key: _scalar(value) for key, value in tags.items()})
    except Exception as exc:
        _handle_failure("MLflow set_tags failed", exc)


def log_params(params: Mapping[str, Any]) -> None:
    """记录训练超参数；MLflow 不可用时遵循 fail-open/fail-closed 配置。"""
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        _mlflow.log_params({key: _scalar(value) for key, value in params.items()})
    except Exception as exc:
        _handle_failure("MLflow log_params failed", exc)


def log_metrics(metrics: Mapping[str, float], step: int | None = None) -> None:
    """记录指标及可选步数，保持指标名和训练契约一致。

    Args:
        metrics: 指标名到数值的映射；命名须与训练契约对齐以便跨 run 对比。
        step: 可选步数（如 epoch），用于 MLflow 时间线展示。

    Note:
        副作用：向当前活跃 MLflow run 写入指标；无活跃 run 时静默跳过
        （与 log_* 家族一致的降级语义）。
    """
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        values = {key: float(value) for key, value in metrics.items()}
        _mlflow.log_metrics(values, step=step)
    except Exception as exc:
        _handle_failure("MLflow log_metrics failed", exc)


def log_artifact(path: str | Path, artifact_path: str | None = None) -> None:
    """上传单个本地产物文件。

    Args:
        path: 本地文件路径。
        artifact_path: 服务端目标子目录；None 落在 run 根目录。

    Note:
        副作用：向 MLflow artifact store 写文件；无活跃 run 时静默跳过。
    """
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        _mlflow.log_artifact(str(path), artifact_path=artifact_path)
    except Exception as exc:
        _handle_failure(f"MLflow log_artifact failed for {path}", exc)


def log_artifacts(path: str | Path, artifact_path: str = "bundle") -> None:
    """递归上传模型 bundle 目录。

    Args:
        path: bundle 根目录，内部结构原样保留。
        artifact_path: 服务端目标子目录，默认 "bundle"。

    Note:
        副作用：向 MLflow artifact store 递归写文件；无活跃 run 时静默跳过。
    """
    if _mlflow is None or _mlflow.active_run() is None:
        return
    try:
        _mlflow.log_artifacts(str(path), artifact_path=artifact_path)
    except Exception as exc:
        _handle_failure(f"MLflow log_artifacts failed for {path}", exc)


def log_model(
    model: Any,
    model_name: str,
    model_dir: str | Path,
    metrics: Mapping[str, float] | None = None,
    params: Mapping[str, Any] | None = None,
    register: bool = True,
    synthetic_smoke_only: bool | None = None,
    tags: Mapping[str, Any] | None = None,
    input_example: Any | None = None,
) -> str | None:
    """记录受支持的模型 flavor，并上传仓库定义的完整 artifact bundle。

    未识别的模型类型（如 SVD embedding bundle）仍可作为可下载原始 bundle 登记版本；
    ``bundle_uri`` 标签始终指向 Serving 使用的契约目录。smoke 工件只记录 run，不进入 registry。
    """
    if _mlflow is None or _mlflow.active_run() is None:
        return None

    model_dir = Path(model_dir)
    metadata = _read_artifact_metadata(model_dir)
    smoke_only = _infer_smoke_only(metadata, synthetic_smoke_only)
    run_tags = {
        "synthetic_smoke_only": str(smoke_only).lower(),
        "promotion_eligible": "false",
        "artifact_schema_version": metadata.get("artifact_schema_version", "unknown"),
    }
    run_tags.update(tags or {})
    set_tags(run_tags)

    if metrics:
        log_metrics(metrics)
    if params:
        log_params(params)
    if model_dir.exists():
        log_artifacts(model_dir, "bundle")

    if smoke_only and register:
        logger.warning(
            "Refusing to register synthetic_smoke_only model %s; run artifacts remain tracked",
            model_name,
        )
        register = False
    if register and metadata.get("artifact_schema_version") != "1.0":
        logger.warning(
            "Refusing to register %s without artifact_schema_version=1.0 metadata",
            model_name,
        )
        register = False

    run_id = active_run_id()
    try:
        info = _log_supported_flavor(
            model,
            model_name if register else None,
            input_example=input_example,
        )
        version = _registered_version(info, model_name, run_id) if register else None
        if register and version is None:
            version = _register_bundle_version(model_name, run_id)
        if register and version is not None:
            _tag_and_alias_candidate(
                model_name=model_name,
                version=version,
                run_id=run_id,
                metadata=metadata,
            )
        return run_id
    except Exception as exc:
        _handle_failure("MLflow model logging/registration failed", exc)
        return run_id


def set_model_alias(
    model_name: str, version: int | str, alias: str = "champion"
) -> None:
    """设置模型别名；champion 只应由显式晋级调用，并执行 candidate 门禁。

    Args:
        model_name: MLflow 注册模型名。
        version: 目标版本号（int 或字符串形式）。
        alias: 别名，仅允许 candidate/champion/previous_champion。

    Raises:
        ValueError: 别名不在白名单、smoke 工件试图获得在线别名，或 champion
            晋级缺少 promotion_eligible 标记/三类证据标签。

    Note:
        副作用：通过 MlflowClient 修改 registry 的 alias 指向（远端状态变更）；
        tracking 未初始化时静默返回。
    """
    mlflow = _ensure_mlflow()
    if mlflow is None:
        return
    normalized_alias = alias.strip().lower()
    if normalized_alias not in {"candidate", "champion", "previous_champion"}:
        raise ValueError(f"Unsupported model alias: {alias}")

    client = mlflow.tracking.MlflowClient()
    model_version = client.get_model_version(model_name, str(version))
    tags = model_version.tags or {}
    if normalized_alias in {"candidate", "champion"}:
        if tags.get("synthetic_smoke_only", "true").lower() != "false":
            raise ValueError(
                "synthetic_smoke_only model cannot receive an online alias"
            )
    if normalized_alias == "champion":
        if tags.get("promotion_eligible", "false").lower() != "true":
            raise ValueError("model version is not promotion_eligible")
        required_evidence = {
            "offline_metrics_evidence",
            "serving_contract_evidence",
            "promotion_approved_by",
        }
        missing = sorted(
            key for key in required_evidence if not str(tags.get(key, "")).strip()
        )
        if missing:
            raise ValueError(f"model version lacks promotion evidence: {missing}")

    if normalized_alias == "champion":
        try:
            old = client.get_model_version_by_alias(model_name, "champion")
            if str(old.version) != str(version):
                client.set_registered_model_alias(
                    model_name, "previous_champion", str(old.version)
                )
        except Exception:
            # 首次晋级不存在上一任 champion。
            pass

    client.set_registered_model_alias(model_name, normalized_alias, str(version))
    logger.info(
        "Model %s version %s now has alias %s",
        model_name,
        version,
        normalized_alias,
    )


def mark_model_promotion_eligible(
    model_name: str,
    version: int | str,
    *,
    offline_metrics_evidence: str,
    serving_contract_evidence: str,
    approved_by: str,
) -> None:
    """写入三类晋级证据；缺证据的 candidate 保持不可晋级。

    证据值必须是可长期访问的报告/运行 URL 或不可变 artifact ID；自由文本式空确认会被拒绝。
    本函数只记录决策，不伪造或推断已通过的阈值。
    """
    evidence = {
        "offline_metrics_evidence": offline_metrics_evidence.strip(),
        "serving_contract_evidence": serving_contract_evidence.strip(),
        "promotion_approved_by": approved_by.strip(),
    }
    missing = sorted(key for key, value in evidence.items() if not value)
    if missing:
        raise ValueError(f"promotion evidence is required: {missing}")

    mlflow = _ensure_mlflow()
    if mlflow is None:
        raise RuntimeError("MLflow is unavailable")
    client = mlflow.tracking.MlflowClient()
    model_version = client.get_model_version(model_name, str(version))
    if (model_version.tags or {}).get(
        "synthetic_smoke_only", "true"
    ).lower() != "false":
        raise ValueError("synthetic_smoke_only model cannot become promotion eligible")
    for key, value in evidence.items():
        client.set_model_version_tag(model_name, str(version), key, value)
    client.set_model_version_tag(model_name, str(version), "promotion_eligible", "true")


def promote_candidate_to_champion(model_name: str) -> str:
    """校验全部证据后将 candidate 晋级为 champion，并保留旧版本回滚。"""
    mlflow = _ensure_mlflow()
    if mlflow is None:
        raise RuntimeError("MLflow is unavailable")
    candidate = mlflow.tracking.MlflowClient().get_model_version_by_alias(
        model_name, "candidate"
    )
    set_model_alias(model_name, candidate.version, "champion")
    return str(candidate.version)


def get_model_bundle_uri(model_name: str, alias: str = "champion") -> str:
    """按模型 alias 解析原始契约 bundle URI，供部署工具下载完整工件。"""
    mlflow = _ensure_mlflow()
    if mlflow is None:
        raise RuntimeError("MLflow is unavailable")
    version = mlflow.tracking.MlflowClient().get_model_version_by_alias(
        model_name, alias
    )
    bundle_uri = (version.tags or {}).get("bundle_uri")
    if not bundle_uri:
        raise ValueError(f"Model {model_name}@{alias} has no bundle_uri tag")
    return bundle_uri


def transition_model_stage(
    model_name: str, version: int, stage: str = "Production"
) -> None:
    """兼容旧 stage 调用并映射到 alias；新代码必须直接使用 candidate/champion。"""
    alias = "champion" if stage.lower() == "production" else "candidate"
    logger.warning("MLflow stages are deprecated; mapping %s to alias %s", stage, alias)
    set_model_alias(model_name, version, alias)


def _read_artifact_metadata(model_dir: Path) -> dict[str, Any]:
    """读取模型目录的 artifact_metadata.json，并要求顶层为 JSON 对象。

    文件不存在表示旧工件并返回空字典；文件存在但不可读、JSON 损坏或类型错误时
    fail-closed，避免注册过程在缺少可信元数据时继续。
    """
    path = model_dir / "artifact_metadata.json"
    if not path.exists():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid artifact metadata: {path}") from exc
    if not isinstance(value, dict):
        raise ValueError(f"Artifact metadata must be an object: {path}")
    return value


def _infer_smoke_only(metadata: Mapping[str, Any], explicit: bool | None) -> bool:
    """合并工件元数据与调用方的 synthetic-smoke 标志，并拒绝二者冲突。

    元数据存在时它是事实来源；显式参数只用于旧工件或一致性复核，不能把 smoke 工件
    伪装成可晋级模型。
    """
    quality = metadata.get("quality") or {}
    metadata_value = bool(quality.get("synthetic_smoke_only", False))
    if explicit is not None and bool(explicit) != metadata_value and metadata:
        raise ValueError(
            "synthetic_smoke_only argument disagrees with artifact metadata"
        )
    return metadata_value if explicit is None else bool(explicit)


def _log_supported_flavor(
    model: Any,
    registered_name: str | None,
    input_example: Any | None = None,
) -> Any | None:
    """按模型类型选择 MLflow XGBoost/PyTorch flavor，并固定运行依赖版本。

    不支持的模型返回 ``None``，上层仍会登记原始 bundle；函数可能向当前 MLflow run
    写模型并创建 registry 版本，初始化或远端错误按全局 required 策略处理。
    """
    if model is None:
        return None
    module = type(model).__module__
    if module.startswith("xgboost"):
        requirements = [
            f"mlflow=={_mlflow.__version__}",
            f"xgboost=={__import__('xgboost').__version__}",
        ]
        return _log_flavor_model(
            _mlflow.xgboost.log_model,
            model,
            registered_name,
            pip_requirements=requirements,
        )
    if hasattr(model, "state_dict") and hasattr(_mlflow, "pytorch"):
        torch = __import__("torch")
        requirements = [f"mlflow=={_mlflow.__version__}", f"torch=={torch.__version__}"]
        return _log_flavor_model(
            _mlflow.pytorch.log_model,
            model,
            registered_name,
            pip_requirements=requirements,
            input_example=input_example,
        )
    logger.info(
        "No deployable MLflow flavor for %s; registering artifact bundle", module
    )
    return None


def _log_flavor_model(
    log_function: Any,
    model: Any,
    registered_name: str | None,
    **extra: Any,
) -> Any:
    """兼容 MLflow 3.x ``name`` 与 2.x ``artifact_path`` 参数调用 flavor logger。

    仅在首个调用抛 ``TypeError`` 时回退旧签名；其他远端/序列化异常不吞掉，避免把真正
    的模型记录失败误判为版本兼容问题。
    """
    kwargs = {"registered_model_name": registered_name} if registered_name else {}
    kwargs.update(extra)
    try:
        # MLflow 3.x 使用 name；若签名不接受该参数，再回退到 2.x 的 artifact_path。
        return log_function(model, name="model", **kwargs)
    except TypeError:
        return log_function(model, artifact_path="model", **kwargs)


def _registered_version(info: Any, model_name: str, run_id: str | None) -> str | None:
    """从 flavor 返回值或 registry 查询解析本次 run 创建的最大模型版本。

    无 run_id 或没有匹配版本时返回 ``None``；查询只接受同一 ``model_name`` 且 run_id
    相同的记录，防止并发注册时误把其他训练任务的版本设为 candidate。
    """
    version = getattr(info, "registered_model_version", None) if info else None
    if version is not None:
        return str(version)
    if run_id is None:
        return None
    client = _mlflow.tracking.MlflowClient()
    matches = client.search_model_versions(f"name='{model_name}'")
    versions = [item for item in matches if item.run_id == run_id]
    if not versions:
        return None
    return str(max(versions, key=lambda item: int(item.version)).version)


def _register_bundle_version(model_name: str, run_id: str | None) -> str | None:
    """没有可部署 flavor 时，用底层 registry client 登记原始契约 bundle。

    MLflow 3.14 的 ``register_model(runs:/...)`` 要求 LoggedModel，而仓库 bundle 是普通 run
    artifact 目录；底层 client 可接受该 URI 并保留来源 run。无 run_id 时不产生版本。
    """
    if run_id is None:
        return None
    client = _mlflow.tracking.MlflowClient()
    try:
        client.get_registered_model(model_name)
    except Exception:
        client.create_registered_model(model_name)
    run = client.get_run(run_id)
    source = f"{run.info.artifact_uri.rstrip('/')}/bundle"
    result = client.create_model_version(
        name=model_name,
        source=source,
        run_id=run_id,
    )
    return str(result.version)


def _tag_and_alias_candidate(
    model_name: str,
    version: str,
    run_id: str | None,
    metadata: Mapping[str, Any],
) -> None:
    """给真实模型版本写入晋级前置标签，并把 candidate alias 指向该版本。

    新版本固定从 ``promotion_eligible=false`` 开始；bundle URI、schema、特征契约与数据集
    ID 形成审计证据。函数不设置 champion，离线指标、Serving 契约和人工批准仍需另行完成。
    """
    client = _mlflow.tracking.MlflowClient()
    version_tags = {
        "synthetic_smoke_only": "false",
        "promotion_eligible": "false",
        "bundle_uri": f"runs:/{run_id}/bundle",
        "artifact_schema_version": str(
            metadata.get("artifact_schema_version", "unknown")
        ),
    }
    if metadata.get("feature_contract_version"):
        version_tags["feature_contract_version"] = str(
            metadata["feature_contract_version"]
        )
    dataset = metadata.get("dataset") or {}
    if dataset.get("dataset_id"):
        version_tags["dataset_id"] = str(dataset["dataset_id"])
    for key, value in version_tags.items():
        client.set_model_version_tag(model_name, str(version), key, value)
    client.set_registered_model_alias(model_name, "candidate", str(version))


def _scalar(value: Any) -> Any:
    """把 MLflow 可直接记录的标量原样返回，其余对象降级为稳定可读文本。"""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)
