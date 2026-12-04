"""XGBoost 粗排与 ONNX 精排的 FastAPI 推理服务。

两个模型从 ``MODEL_DIR`` 独立加载；artifact metadata、feature schema、输入维度、输出顺序或
``fine-v2`` 契约任一不一致都会 fail-closed。不可用模型的端点返回 HTTP 503，健康状态为
``degraded``/``not_ready``，另一模型仍可独立服务；缺少可选运行库也只影响对应模型槽位。
"""

import json
import logging
import os
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, List, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

# 运行库在进程级可选；缺少某个库时只保持对应模型未加载，而不是伪造就绪。
try:
    import onnxruntime as ort

    HAS_ONNX = True
except ImportError:
    ort = None
    HAS_ONNX = False

try:
    import xgboost as xgb

    HAS_XGB = True
except ImportError:
    xgb = None
    HAS_XGB = False

# bundle 清单模块在容器里与 app.py 同目录（Dockerfile 显式 COPY）；
# 从仓库根以 PYTHONPATH=ml 运行时走 scripts 包。两条路径指向同一份实现。
try:
    from bundle_manifest import BUNDLE_MANIFEST_FILE, verify_manifest
except ImportError:  # pragma: no cover - 本地开发路径
    from scripts.bundle_manifest import BUNDLE_MANIFEST_FILE, verify_manifest

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """在应用接收请求前一次性加载模型 session，并在整个进程生命周期复用。"""
    load_models()
    yield


app = FastAPI(title="推荐系统模型服务", version="1.1.0", lifespan=lifespan)

# 进程内模型 session 由 lifespan 初始化；多 worker 部署时每个进程各持一份。
coarse_model: Any = None
fine_model: Any = None
EXPECTED_COARSE_FEATURE_DIM = 50
EXPECTED_FINE_FEATURE_DIM = 500
EXPECTED_FINE_CONTRACT_VERSION = "fine-v2"
# 单次推理 batch 上限：防止超大请求拖垮模型推理与响应内存（与维度校验同为 400 拒绝）。
MAX_BATCH_SIZE = 4096
coarse_feature_dim = EXPECTED_COARSE_FEATURE_DIM
fine_feature_dim = EXPECTED_FINE_FEATURE_DIM
model_versions = {
    "coarse": os.environ.get("MODEL_VERSION", "unknown"),
    "fine": os.environ.get("MODEL_VERSION", "unknown"),
}
coarse_model_name = "xgboost_coarse"
fine_model_name = "dcnv2_fine"

# MODEL_DIR 下的 artifact bundle 布局；训练导出和容器挂载必须遵守相同文件名。
XGB_SUBDIR = "xgb"
DCNV2_SUBDIR = "dcnv2"
XGB_MODEL_FILE = "coarse_model.json"
FEATURE_SCHEMA_FILE = "feature_schema.json"
DCNV2_MODEL_FILE = "dcnv2_model.onnx"
ARTIFACT_METADATA_FILE = "artifact_metadata.json"
ALLOW_SYNTHETIC_SMOKE_MODEL = os.environ.get(
    "ALLOW_SYNTHETIC_SMOKE_MODEL", "false"
).lower() in {"1", "true", "yes"}

# 生产部署必须打开：缺少 bundle_manifest.json 视为不可加载。默认关闭只是为了兼容
# 尚未锁定的本地/历史 bundle，CI 的 serving 验收显式设置为 true。
REQUIRE_BUNDLE_MANIFEST = os.environ.get(
    "REQUIRE_BUNDLE_MANIFEST", "false"
).lower() in {"1", "true", "yes"}

# 各模型槽位实际加载的 bundle 指纹，由 /health 暴露，便于与训练 run / MLflow 对账。
bundle_sha256s = {"coarse": "", "fine": ""}

# 静态演示系数没有针对当前 bundle 拟合，输出不能解释为生产已校准概率。
CALIBRATE_COARSE_A = 2.0
CALIBRATE_COARSE_B = -1.0
CALIBRATE_FINE_A = 1.5
CALIBRATE_FINE_B = -0.5


class CoarseRequest(BaseModel):
    """粗排请求，features 是 batch_size × 50 的特征矩阵。"""

    features: List[List[float]] = Field(
        ..., description="50 维粗排特征列表，batch 在前"
    )


class FineRequest(BaseModel):
    """精排请求，features 是 batch_size × 500 的特征矩阵。"""

    features: List[List[float]] = Field(
        ..., description="500 维精排特征列表，batch 在前"
    )


class CalibrateRequest(BaseModel):
    """校准请求：对原始分数应用配置中的 logistic 演示变换。"""

    scores: List[float]
    model: str = Field("coarse", description="要校准的模型：coarse/fine")


class CoarseResponse(BaseModel):
    """粗排响应：每个输入样本对应一个 0..1 分数。"""

    scores: List[float]
    model_name: str
    model_version: str
    feature_dim: int
    latency_ms: float


class FineResponse(BaseModel):
    """精排响应：六目标顺序固定为 ctr、like、collect、dwell、comment、share。"""

    ctr: List[float]
    like: List[float]
    collect: List[float]
    dwell: List[float]
    comment: List[float]
    share: List[float]
    model_name: str
    model_version: str
    feature_dim: int
    latency_ms: float


class HealthResponse(BaseModel):
    """健康响应，暴露模型就绪状态、特征维度与 bundle 指纹。"""

    status: str
    coarse_model_loaded: bool
    fine_model_loaded: bool
    model_name: dict
    model_version: dict
    feature_dim: dict
    bundle_sha256: dict


class CalibrateResponse(BaseModel):
    """校准响应，返回与输入分数同长度的概率。"""

    calibrated_scores: List[float]
    model: str


def _validate_feature_schema(
    schema_path: str,
    metadata: dict,
    expected_dim: int,
    expected_contract_version: str | None = None,
) -> dict:
    """校验 schema 与 metadata 的维度、名称顺序和可选版本，兼容才返回 schema。

    任一不一致都在模型反序列化前抛错，防止“模型能加载但特征语义错误”的静默故障。
    """
    if not os.path.exists(schema_path):
        raise ValueError(f"模型缺少 {FEATURE_SCHEMA_FILE}: {schema_path}")
    with open(schema_path, "r", encoding="utf-8") as file:
        schema = json.load(file)
    if not isinstance(schema, dict):
        raise ValueError("feature schema 必须是 JSON object")

    schema_dim = int(schema.get("feature_dim", -1))
    schema_names = schema.get("feature_names")
    metadata_names = metadata.get("feature_names")
    metadata_dim = (metadata.get("stats") or {}).get("num_features")
    if schema_dim != expected_dim:
        raise ValueError(
            f"feature schema 维度 {schema_dim} != serving 契约 {expected_dim}"
        )
    if not isinstance(schema_names, list) or len(schema_names) != schema_dim:
        raise ValueError("feature schema 的 feature_names 数量与 feature_dim 不一致")
    if metadata_names != schema_names:
        raise ValueError("artifact metadata 与 feature schema 的特征名称/顺序不一致")
    if metadata_dim is not None and int(metadata_dim) != schema_dim:
        raise ValueError("artifact metadata 与 feature schema 的特征维度不一致")
    if expected_contract_version is not None:
        schema_contract = schema.get("feature_contract_version")
        metadata_contract = metadata.get("feature_contract_version")
        if schema_contract != expected_contract_version:
            raise ValueError(
                f"feature schema 契约 {schema_contract} != {expected_contract_version}"
            )
        if metadata_contract != expected_contract_version:
            raise ValueError(
                f"artifact metadata 契约 {metadata_contract} != {expected_contract_version}"
            )
    return schema


def _load_artifact_metadata(model_path: str) -> dict:
    """读取 artifact schema v1 元数据并执行 synthetic-smoke 加载门禁。

    metadata 缺失、版本不支持或 smoke 模型未显式授权时均失败，不允许通过默认值绕过。
    """
    metadata_path = os.path.join(os.path.dirname(model_path), ARTIFACT_METADATA_FILE)
    if not os.path.exists(metadata_path):
        raise ValueError(f"模型缺少 {ARTIFACT_METADATA_FILE}: {metadata_path}")
    with open(metadata_path, "r", encoding="utf-8") as file:
        metadata = json.load(file)
    if metadata.get("artifact_schema_version") != "1.0":
        raise ValueError("不支持的 artifact_schema_version")
    quality = metadata.get("quality") or {}
    if quality.get("synthetic_smoke_only") and not ALLOW_SYNTHETIC_SMOKE_MODEL:
        raise ValueError(
            "拒绝加载 synthetic_smoke_only 模型；仅本地契约测试可显式设置 "
            "ALLOW_SYNTHETIC_SMOKE_MODEL=true"
        )
    return metadata


def _enforce_bundle_manifest(
    bundle_dir: str, expected_dim: int, expected_contract: str | None
) -> str:
    """校验 bundle 清单，返回 bundle_sha256；不一致时抛错使该模型不加载。

    <p>清单存在时做全量校验：文件集合、逐文件大小/哈希、bundle 指纹、契约维度与版本。
    清单缺失时按 ``REQUIRE_BUNDLE_MANIFEST`` 决定：生产为 true 直接拒绝，否则只告警，
    兼容尚未锁定的本地/历史 bundle。

    Args:
        bundle_dir: 单个模型的 bundle 目录（含 bundle_manifest.json）。
        expected_dim: serving 契约要求的特征维度。
        expected_contract: serving 契约要求的特征契约版本；粗排为 None。

    Returns:
        bundle 指纹；未锁定时返回空串。
    """
    manifest_path = os.path.join(bundle_dir, BUNDLE_MANIFEST_FILE)
    if not os.path.exists(manifest_path):
        if REQUIRE_BUNDLE_MANIFEST:
            raise ValueError(
                f"缺少 {BUNDLE_MANIFEST_FILE}，拒绝加载未锁定 bundle: {bundle_dir}"
            )
        logger.warning("bundle 未锁定（缺少 %s）: %s", BUNDLE_MANIFEST_FILE, bundle_dir)
        return ""
    manifest = verify_manifest(
        bundle_dir,
        expected_dim=expected_dim,
        expected_contract=expected_contract,
    )
    return str(manifest.get("bundle_sha256", ""))


def load_xgboost(model_dir: str) -> None:
    """依次校验 metadata/schema/模型维度后加载 50D XGBoost 粗排 bundle。

    依赖、文件或契约任一失败都保持 ``coarse_model`` 为空，使粗排端点返回 503；异常只记录
    本模型槽位，不影响精排模型继续加载。
    """
    global coarse_model, coarse_feature_dim, coarse_model_name
    if not HAS_XGB:
        logger.warning("XGBoost 没装，粗排接口不可用")
        return

    xgb_path = os.path.join(model_dir, XGB_SUBDIR, XGB_MODEL_FILE)
    schema_path = os.path.join(model_dir, XGB_SUBDIR, FEATURE_SCHEMA_FILE)
    if not os.path.exists(xgb_path):
        logger.info(f"粗排模型不存在 {xgb_path}，粗排接口不可用")
        return

    try:
        metadata = _load_artifact_metadata(xgb_path)
        _validate_feature_schema(schema_path, metadata, EXPECTED_COARSE_FEATURE_DIM)
        # 制品锁定：模型文件、schema、metadata 必须与训练产出的清单逐字节一致。
        bundle_sha = _enforce_bundle_manifest(
            os.path.dirname(xgb_path), EXPECTED_COARSE_FEATURE_DIM, None
        )
        candidate_model = xgb.Booster()
        candidate_model.load_model(xgb_path)
        model_dim = int(candidate_model.num_features())
        if model_dim != EXPECTED_COARSE_FEATURE_DIM:
            raise ValueError(
                f"XGBoost 输入维度 {model_dim} != serving 契约 {EXPECTED_COARSE_FEATURE_DIM}"
            )
        coarse_model = candidate_model
        coarse_feature_dim = EXPECTED_COARSE_FEATURE_DIM
        coarse_model_name = str(metadata.get("model_name", coarse_model_name))
        model_versions["coarse"] = str(metadata.get("version", "unknown"))
        bundle_sha256s["coarse"] = bundle_sha
        logger.info(f"粗排模型加载成功，维度 {coarse_feature_dim}，路径 {xgb_path}")
    except Exception as e:
        logger.error(f"粗排模型加载失败: {e}")
        coarse_model = None


def load_onnx(model_dir: str) -> None:
    """加载 500D fine-v2 ONNX，并校验六目标输出名称及固定顺序。

    依赖、文件、输入 shape 或契约任一失败都保持 ``fine_model`` 为空，使精排端点返回 503；
    动态 batch 可以是符号值，但第二维必须静态等于 500。
    """
    global fine_model, fine_feature_dim, fine_model_name
    if not HAS_ONNX:
        logger.warning("ONNX Runtime 没装，精排接口不可用")
        return

    onnx_path = os.path.join(model_dir, DCNV2_SUBDIR, DCNV2_MODEL_FILE)
    schema_path = os.path.join(model_dir, DCNV2_SUBDIR, FEATURE_SCHEMA_FILE)
    if not os.path.exists(onnx_path):
        logger.info(f"精排模型不存在 {onnx_path}，精排接口不可用")
        return

    try:
        metadata = _load_artifact_metadata(onnx_path)
        _validate_feature_schema(
            schema_path,
            metadata,
            EXPECTED_FINE_FEATURE_DIM,
            EXPECTED_FINE_CONTRACT_VERSION,
        )
        # 精排还要核对契约版本，避免旧契约（如 fine-hash-v1）模型被当作 fine-v2 加载。
        bundle_sha = _enforce_bundle_manifest(
            os.path.dirname(onnx_path),
            EXPECTED_FINE_FEATURE_DIM,
            EXPECTED_FINE_CONTRACT_VERSION,
        )
        candidate_model = ort.InferenceSession(onnx_path)
        # batch 可为符号维度，但特征维必须是静态 500，Serving 才能拒绝错位向量。
        input_meta = candidate_model.get_inputs()[0]
        input_shape = input_meta.shape
        if (
            len(input_shape) != 2
            or not isinstance(input_shape[1], int)
            or input_shape[1] != EXPECTED_FINE_FEATURE_DIM
        ):
            raise ValueError(
                f"ONNX 输入 shape {input_shape} 不符合动态 batch × {EXPECTED_FINE_FEATURE_DIM} 契约"
            )
        output_names = [output.name for output in candidate_model.get_outputs()]
        expected_outputs = ["ctr", "like", "collect", "dwell", "comment", "share"]
        if output_names != expected_outputs:
            raise ValueError(
                f"ONNX 输出顺序 {output_names} != 多任务契约 {expected_outputs}"
            )
        fine_model = candidate_model
        fine_feature_dim = EXPECTED_FINE_FEATURE_DIM
        fine_model_name = str(metadata.get("model_name", fine_model_name))
        model_versions["fine"] = str(metadata.get("version", "unknown"))
        bundle_sha256s["fine"] = bundle_sha
        logger.info(f"精排模型加载成功，维度 {fine_feature_dim}，路径 {onnx_path}")
    except Exception as e:
        logger.error(f"精排模型加载失败: {e}")
        fine_model = None


def load_models() -> None:
    """进程启动时先清空旧引用，再独立加载粗排和精排两个模型槽位。"""
    global coarse_model, fine_model, coarse_feature_dim, fine_feature_dim
    coarse_model = None
    fine_model = None
    coarse_feature_dim = EXPECTED_COARSE_FEATURE_DIM
    fine_feature_dim = EXPECTED_FINE_FEATURE_DIM
    model_dir = os.environ.get("MODEL_DIR", "./models")
    load_xgboost(model_dir)
    load_onnx(model_dir)


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    """只有两个通过契约校验的模型都已加载才报告 healthy。

    单模型就绪报告 degraded，均未就绪报告 not_ready；响应同时暴露版本和维度供探针核验。
    """
    return HealthResponse(
        status=(
            "healthy"
            if coarse_model is not None and fine_model is not None
            else "degraded"
            if coarse_model is not None or fine_model is not None
            else "not_ready"
        ),
        coarse_model_loaded=coarse_model is not None,
        fine_model_loaded=fine_model is not None,
        model_name={"coarse": coarse_model_name, "fine": fine_model_name},
        model_version=model_versions,
        feature_dim={"coarse": coarse_feature_dim, "fine": fine_feature_dim},
        bundle_sha256=dict(bundle_sha256s),
    )


def _validate_features(features: np.ndarray, expected_dim: int, label: str) -> None:
    """校验特征矩阵 shape、batch 上限与有限性。

    Args:
        features: (N, dim) 特征矩阵。
        expected_dim: 模型契约要求的特征维度。
        label: 错误消息前缀（"粗排"/"精排"），便于客户端定位。

    Raises:
        HTTPException: 维度不符、batch 超过 MAX_BATCH_SIZE 或含 NaN/Inf 时
            抛 400；维度检查优先于 batch 上限，保持错误语义稳定。

    Note:
        fail-closed 校验：任何非法输入都不进入模型推理，
        避免超大 batch 或 NaN/Inf 污染模型输出。
    """
    if features.ndim != 2 or features.shape[1] != expected_dim:
        raise HTTPException(
            status_code=400,
            detail=f"{label}特征维度不对，需要 {expected_dim} 维，实际传了 {features.shape[1] if features.ndim == 2 else '?'} 维",
        )
    if features.shape[0] > MAX_BATCH_SIZE:
        raise HTTPException(
            status_code=400,
            detail=f"{label}batch 超过上限 {MAX_BATCH_SIZE} 行，实际 {features.shape[0]} 行",
        )
    if not np.isfinite(features).all():
        raise HTTPException(status_code=400, detail=f"{label}特征必须全部为有限数值")


@app.post("/v1/predict/coarse", response_model=CoarseResponse)
async def predict_coarse(request: CoarseRequest) -> CoarseResponse:
    """批量计算 50D 粗排分数；模型未就绪返回 503，其他 shape 返回 400。"""
    if coarse_model is None:
        raise HTTPException(status_code=503, detail="粗排模型没加载")

    start = time.time()
    features = np.array(request.features, dtype=np.float32)
    _validate_features(features, coarse_feature_dim, "粗排")

    # 序列化 booster 以 f0..f49 位置名训练，推理 DMatrix 必须复用相同名称。
    feature_names = [f"f{i}" for i in range(coarse_feature_dim)]
    dmatrix = xgb.DMatrix(features, feature_names=feature_names)
    scores = coarse_model.predict(dmatrix).tolist()
    latency_ms = (time.time() - start) * 1000

    return CoarseResponse(
        scores=scores,
        model_name=coarse_model_name,
        model_version=model_versions["coarse"],
        feature_dim=coarse_feature_dim,
        latency_ms=latency_ms,
    )


@app.post("/v1/predict/fine", response_model=FineResponse)
async def predict_fine(request: FineRequest) -> FineResponse:
    """计算 500D fine-v2，并按固定名称返回六个任务的整批得分。"""
    if fine_model is None:
        raise HTTPException(status_code=503, detail="精排模型没加载")

    start = time.time()
    features = np.array(request.features, dtype=np.float32)
    _validate_features(features, fine_feature_dim, "精排")

    input_name = fine_model.get_inputs()[0].name
    outputs = fine_model.run(None, {input_name: features})
    latency_ms = (time.time() - start) * 1000

    # 加载时已强制六输出；这里的 share 回退只防御测试或外部代码替换进程内 session。
    share_scores = outputs[5].tolist() if len(outputs) > 5 else [0.0] * len(features)
    return FineResponse(
        ctr=outputs[0].tolist(),
        like=outputs[1].tolist(),
        collect=outputs[2].tolist(),
        dwell=outputs[3].tolist(),
        comment=outputs[4].tolist(),
        share=share_scores,
        model_name=fine_model_name,
        model_version=model_versions["fine"],
        feature_dim=fine_feature_dim,
        latency_ms=latency_ms,
    )


@app.post("/v1/calibrate", response_model=CalibrateResponse)
async def calibrate_scores(request: CalibrateRequest) -> CalibrateResponse:
    """使用未拟合默认参数执行 ``1/(1+exp(-(A*score+B)))``。

    该端点只是确定性变换，不证明返回值是当前 bundle 数据集上的已校准 CTR/互动概率。
    """
    scores = np.array(request.scores, dtype=np.float32)
    if request.model == "coarse":
        A, B = CALIBRATE_COARSE_A, CALIBRATE_COARSE_B
    elif request.model == "fine":
        A, B = CALIBRATE_FINE_A, CALIBRATE_FINE_B
    else:
        raise HTTPException(status_code=400, detail="model 只能是 coarse 或 fine")

    calibrated = 1.0 / (1.0 + np.exp(-(A * scores + B)))
    return CalibrateResponse(
        calibrated_scores=calibrated.tolist(),
        model=request.model,
    )


@app.post("/v1/predict/batch")
async def predict_batch(
    coarse_request: CoarseRequest, fine_request: Optional[FineRequest] = None
) -> dict[str, Any]:
    """在一次 HTTP 调用中执行粗排，并在提供请求时继续执行精排。

    两阶段仍分别使用各自就绪/维度校验；精排失败不会伪造成只有粗排的成功响应。
    """
    coarse_result = await predict_coarse(coarse_request)
    result = {"coarse": coarse_result.dict()}
    if fine_request:
        fine_result = await predict_fine(fine_request)
        result["fine"] = fine_result.dict()
    return result


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
