#!/usr/bin/env python3
"""DCN-V2 精排（及 XGB 粗排）的离线 shadow/canary 评估与 champion 晋升门禁。

在影子样本集上对比 candidate 与 champion（或多目标基线）：

- 输入样本与 ``pit_join.py`` 输出格式兼容：{user_id, note_id, features:[D], labels:{ctr,like,collect,dwell,comment,share}}；
  D=500 走 ``fine-hash-v1`` 契约，D=50 走 ``coarse-v1`` 契约（粗排只有 ctr 一列分数，其余目标 0）。
- 指标：每个 target 的 AUC（样本数不足或单类全为 0 时跳过并记录）、按 user 分组的 NDCG@k
  （score/relevance = 六目标预测/标签的加权和，权重 ``--weights`` 默认 [1,1,1,0.5,1,1]）、
  按 ``crc32(user_id) % 10`` 的 10 群分群 NDCG。
- 显著性：对 user 做有放回 bootstrap ``--iterations`` 次（固定 seed，确定性），
  估计 candidate−champion 的 NDCG@k 差值 95% 置信区间。
- 门禁（全部满足才 passed）：
  1. schema_match：样本维度 == 模型输入维度 == 契约维度，且 feature_schema/artifact_metadata
     的名称顺序、契约版本、artifact_schema_version 一致（fail-closed，镜像 serving/app.py 语义）；
  2. auc：每个达标 target（样本数 >= --min-target-samples 且正负样本都有）AUC > 0.5；
  3. ndcg_significance：有 champion 时 bootstrap CI 下界 > 0；无 champion 时 NDCG@k
     必须超过 --baseline-ndcg（默认 0.3）；
  4. worst_segment：最差分群 NDCG@k 不低于总体 − 0.1。
- ``--apply`` 且全部通过时：调用 ``mlflow_tracker`` 写入三类晋升证据并移动 ``champion``
  （旧 champion 自动降为 previous_champion）。未通过只输出原因，绝不晋升。

当前真实制品（``recsys-dcnv2-fine`` v2 candidate，三目标无正样本、非平台分布）在缺少真实
PIT 样本时预期 ``hold``；本脚本只做评估，不重训模型。同一输入+seed 输出逐字节相同
（无时间戳、无随机、浮点统一 6 位舍入）。

运行示例：:

    python ml/scripts/shadow_canary.py \\
        --samples samples.jsonl \\
        --candidate ml/models/integration/dcnv2 \\
        --out evidence.json

    # 有 champion 基线时对比，通过后晋升（需 MLflow 可达且候选版本已登记）：
    python ml/scripts/shadow_canary.py \\
        --samples samples.jsonl \\
        --candidate ml/models/integration/dcnv2 \\
        --champion ml/models/integration/dcnv2-old \\
        --out evidence.json --apply --model-name recsys-dcnv2-fine \\
        --candidate-version 2 --approved-by reviewer@example.invalid
"""

from __future__ import annotations

import argparse
import json
import sys
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

# 直接执行时把 ml 根加入导入路径，与 tests/python/ml/conftest.py 的约定一致。
_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.baseline_data import EVENT_LABELS, FINE_CONTRACT_VERSION  # noqa: E402
from scripts import mlflow_tracker  # noqa: E402

SCHEMA_VERSION = "shadow-canary-v1"
FINE_DIM = 500
COARSE_DIM = 50
DEFAULT_WEIGHTS = [1.0, 1.0, 1.0, 0.5, 1.0, 1.0]

# 运行库可选：缺少 onnxruntime/xgboost 时对应加载器不可用，评估核心不受影响。
try:
    import onnxruntime as ort

    HAS_ONNX = True
except ImportError:  # pragma: no cover - 依赖缺失路径
    ort = None  # type: ignore[assignment]
    HAS_ONNX = False

try:
    import xgboost as xgb

    HAS_XGB = True
except ImportError:  # pragma: no cover - 依赖缺失路径
    xgb = None  # type: ignore[assignment]
    HAS_XGB = False

try:
    from sklearn.metrics import roc_auc_score

    HAS_SKLEARN = True
except ImportError:  # pragma: no cover - 依赖缺失路径
    roc_auc_score = None  # type: ignore[assignment]
    HAS_SKLEARN = False


@dataclass(frozen=True)
class Sample:
    """一条评估样本：固定 500D/50D 特征与 EVENT_LABELS 顺序的六目标 0/1 标签。"""

    user_id: int
    note_id: int
    features: np.ndarray
    labels: np.ndarray


@dataclass(frozen=True)
class ModelMeta:
    """加载模型后固化的 schema 元数据，供 schema_match 门禁与 evidence 输出。"""

    feature_dim: int
    contract_version: str | None
    model_name: str


class Predictor:
    """模型推理适配：``predict`` 返回 (N, 6) 的 EVENT_LABELS 顺序概率矩阵。"""

    def predict(self, features: np.ndarray) -> np.ndarray:
        """把 (N, dim) 特征矩阵映射为 (N, 6) 分数矩阵。

        Args:
            features: float32/float64 特征矩阵，维度须与 meta.feature_dim 一致。

        Returns:
            np.ndarray: 列序与 EVENT_LABELS 对齐的概率矩阵。

        Raises:
            NotImplementedError: 基类未实现，必须由子类提供推理。
        """
        raise NotImplementedError

    @property
    def meta(self) -> ModelMeta:
        """返回加载时固化的 schema 元数据（维度/契约版本/模型名）。

        Raises:
            NotImplementedError: 基类未实现。
        """
        raise NotImplementedError


class OnnxPredictor(Predictor):
    """500D DCN-V2 ONNX 推理；加载时已强制输入 shape 与六输出顺序。"""

    def __init__(self, model_path: Path, meta: ModelMeta):
        """创建 ONNX InferenceSession 并绑定元数据。

        Args:
            model_path: dcnv2_model.onnx 文件路径。
            meta: load_predictor 校验通过后固化的元数据。

        Raises:
            RuntimeError: onnxruntime 未安装（可选依赖缺失 fail-fast）。
        """
        if not HAS_ONNX:
            raise RuntimeError("onnxruntime is not installed")
        self._session = ort.InferenceSession(str(model_path))
        self._meta = meta

    def predict(self, features: np.ndarray) -> np.ndarray:
        """执行 ONNX 推理并把六个输出堆叠为 (N, 6) 矩阵。

        Args:
            features: (N, 500) 特征矩阵，内部转 float32。

        Returns:
            np.ndarray: 六目标分数按列堆叠的结果矩阵。
        """
        input_name = self._session.get_inputs()[0].name
        outputs = self._session.run(None, {input_name: features.astype(np.float32)})
        return np.stack(outputs, axis=1)

    @property
    def meta(self) -> ModelMeta:
        """返回构造时绑定的模型元数据。"""
        return self._meta


class XgbPredictor(Predictor):
    """50D XGBoost 粗排推理：只有 ctr 一列分数，其余目标列置 0。"""

    def __init__(self, model_path: Path, meta: ModelMeta):
        """加载 XGBoost Booster 并绑定元数据。

        Args:
            model_path: coarse_model.json 模型文件路径。
            meta: 校验通过后固化的元数据。

        Raises:
            RuntimeError: xgboost 未安装（可选依赖缺失 fail-fast）。
        """
        if not HAS_XGB:
            raise RuntimeError("xgboost is not installed")
        self._booster = xgb.Booster()
        self._booster.load_model(str(model_path))
        self._meta = meta

    def predict(self, features: np.ndarray) -> np.ndarray:
        """推理 CTR 分数并补齐其余五列为 0 的多目标布局。

        Args:
            features: (N, feature_dim) 特征矩阵；feature_names 按 f0..f{n-1}
                生成以匹配训练期 schema。

        Returns:
            np.ndarray: (N, 6) 矩阵，仅第 0 列（ctr）有分数。
        """
        dmatrix = xgb.DMatrix(
            features.astype(np.float32),
            feature_names=[f"f{i}" for i in range(self._meta.feature_dim)],
        )
        scores = self._booster.predict(dmatrix)
        n = len(features)
        result = np.zeros((n, len(EVENT_LABELS)), dtype=np.float64)
        result[:, 0] = scores
        return result

    @property
    def meta(self) -> ModelMeta:
        """返回构造时绑定的模型元数据。"""
        return self._meta


def load_predictor(model_path: str | Path) -> Predictor:
    """按 bundle 布局加载 candidate/champion，并执行 serving 同源契约校验。

    ``model_path`` 可以是模型文件，也可以是包含模型文件的 bundle 目录（dcnv2/ 或 xgb/
    布局）。校验规则镜像 ``ml/serving/app.py`` 的 fail-closed 语义：artifact_schema_version、
    feature_schema 维度/名称/顺序、metadata 一致性与 fine-hash-v1 契约版本任一不一致都抛错，
    不允许通过默认值绕过；``synthetic_smoke_only`` 工件拒绝加载。
    """
    path = Path(model_path)
    model_file = _resolve_model_file(path)
    bundle_dir = model_file.parent
    schema_path = bundle_dir / "feature_schema.json"
    metadata_path = bundle_dir / "artifact_metadata.json"

    if not schema_path.exists():
        raise ValueError(f"模型缺少 feature_schema.json: {schema_path}")
    if not metadata_path.exists():
        raise ValueError(f"模型缺少 artifact_metadata.json: {metadata_path}")
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    if not isinstance(schema, dict):
        raise ValueError("feature schema 必须是 JSON object")

    quality = metadata.get("quality") or {}
    if quality.get("synthetic_smoke_only"):
        raise ValueError("拒绝加载 synthetic_smoke_only 模型")

    if model_file.suffix == ".onnx":
        expected_dim = FINE_DIM
        expected_contract = FINE_CONTRACT_VERSION
    elif model_file.suffix == ".json":
        expected_dim = COARSE_DIM
        expected_contract = None
    else:
        raise ValueError(f"不支持的模型文件类型: {model_file.suffix}")

    if metadata.get("artifact_schema_version") != "1.0":
        raise ValueError("不支持的 artifact_schema_version")
    schema_dim = int(schema.get("feature_dim", -1))
    schema_names = schema.get("feature_names")
    metadata_names = metadata.get("feature_names")
    if schema_dim != expected_dim:
        raise ValueError(f"feature schema 维度 {schema_dim} != 契约 {expected_dim}")
    if not isinstance(schema_names, list) or len(schema_names) != schema_dim:
        raise ValueError("feature schema 的 feature_names 数量与 feature_dim 不一致")
    if metadata_names != schema_names:
        raise ValueError("artifact metadata 与 feature schema 的特征名称/顺序不一致")
    if expected_contract is not None:
        if schema.get("feature_contract_version") != expected_contract:
            raise ValueError(
                f"feature schema 契约 {schema.get('feature_contract_version')} != {expected_contract}"
            )
        if metadata.get("feature_contract_version") != expected_contract:
            raise ValueError(
                f"artifact metadata 契约 {metadata.get('feature_contract_version')} != {expected_contract}"
            )

    meta = ModelMeta(
        feature_dim=expected_dim,
        contract_version=expected_contract,
        model_name=str(metadata.get("model_name", model_file.stem)),
    )

    if model_file.suffix == ".onnx":
        session = ort.InferenceSession(str(model_file))
        input_shape = session.get_inputs()[0].shape
        if (
            len(input_shape) != 2
            or not isinstance(input_shape[1], int)
            or input_shape[1] != FINE_DIM
        ):
            raise ValueError(
                f"ONNX 输入 shape {input_shape} 不符合动态 batch × {FINE_DIM} 契约"
            )
        output_names = [output.name for output in session.get_outputs()]
        if output_names != list(EVENT_LABELS):
            raise ValueError(
                f"ONNX 输出顺序 {output_names} != 多任务契约 {list(EVENT_LABELS)}"
            )
        return OnnxPredictor(model_file, meta)

    booster = xgb.Booster()
    booster.load_model(str(model_file))
    if int(booster.num_features()) != COARSE_DIM:
        raise ValueError(
            f"XGBoost 输入维度 {booster.num_features()} != serving 契约 {COARSE_DIM}"
        )
    return XgbPredictor(model_file, meta)


def _resolve_model_file(path: Path) -> Path:
    """目录输入时在 bundle 布局中找模型文件；文件输入直接使用。"""
    if path.is_dir():
        for name in ("dcnv2_model.onnx", "coarse_model.json"):
            candidate = path / name
            if candidate.exists():
                return candidate
        raise ValueError(f"bundle 目录缺少模型文件: {path}")
    return path


def load_samples(samples_path: str | Path) -> list[Sample]:
    """读取 pit_join.py 输出的 JSONL 样本，并强制统一维度与标签键序。"""
    path = Path(samples_path)
    samples: list[Sample] = []
    dim: int | None = None
    with path.open("r", encoding="utf-8") as file:
        for line in file:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            features = np.asarray(row["features"], dtype=np.float64)
            if features.ndim != 1 or features.shape[0] not in (FINE_DIM, COARSE_DIM):
                raise ValueError(
                    f"特征维度必须为 {FINE_DIM} 或 {COARSE_DIM}，实际 {features.shape[0]}"
                )
            if dim is None:
                dim = int(features.shape[0])
            elif int(features.shape[0]) != dim:
                raise ValueError("样本特征维度不一致")
            labels = _labels_from_row(row)
            samples.append(
                Sample(
                    user_id=int(row["user_id"]),
                    note_id=int(row["note_id"]),
                    features=features,
                    labels=labels,
                )
            )
    if not samples:
        raise ValueError(f"样本文件为空: {path}")
    return samples


def _labels_from_row(row: Mapping[str, Any]) -> np.ndarray:
    """把 labels 映射为 EVENT_LABELS 顺序的 0/1 数组；缺失键或非法值拒绝。"""
    raw = row.get("labels")
    if not isinstance(raw, Mapping):
        raise ValueError("labels 必须是对象")
    labels = np.zeros(len(EVENT_LABELS), dtype=np.float64)
    for index, name in enumerate(EVENT_LABELS):
        if name not in raw:
            continue
        value = raw[name]
        if value not in (0, 1):
            raise ValueError(f"label {name} 必须是 0/1，实际 {value!r}")
        labels[index] = float(value)
    return labels


def _user_segment(user_id: int) -> int:
    """稳定分群：crc32(user_id) % 10，跨进程/跨语言一致。"""
    return zlib.crc32(str(user_id).encode("utf-8")) % 10


def _auc(predictions: np.ndarray, labels: np.ndarray) -> float:
    """计算单个 target 的 AUC。

    Args:
        predictions: (N,) 分数向量。
        labels: (N,) 二值标签向量。

    Returns:
        float: AUC 值；标签无正负区分（全正或全负）时返回 None 的调用约定
            由本函数以 0.0 兜底——正样本数为 0 或等于总数时直接返回 0.0。
    """
    positives = int(labels.sum())
    if positives == 0 or positives == len(labels):
        return None
    return float(roc_auc_score(labels, predictions))


def _ndcg_at_k(scores: np.ndarray, relevance: np.ndarray, k: int) -> float:
    """按 score 降序排序后计算单用户 NDCG@k。

    Args:
        scores: (N,) 排序依据的加权分数。
        relevance: (N,) 加权相关度（标签 @ 权重）。
        k: 截断位置。

    Returns:
        float: NDCG ∈ [0,1]；ideal 相关度全 0 时返回 0.0（防除零）。

    Note:
        argsort 的稳定排序保证并列分数顺序确定，evidence 可复现。
    """
    order = np.argsort(-scores)
    relevance_sorted = relevance[order][:k]
    ideal = np.sort(relevance)[::-1][:k]
    if ideal.sum() <= 0:
        return 0.0
    dcg = sum((2.0**r - 1.0) / np.log2(i + 2) for i, r in enumerate(relevance_sorted))
    idcg = sum((2.0**r - 1.0) / np.log2(i + 2) for i, r in enumerate(ideal))
    return float(dcg / idcg) if idcg > 0 else 0.0


class ShadowCanaryEvaluator:
    """评估核心：与模型加载解耦，predict 函数注入即可单测。"""

    def __init__(
        self,
        samples: Sequence[Sample],
        weights: Sequence[float],
        *,
        seed: int = 42,
        iterations: int = 1000,
        k: int = 10,
        min_target_samples: int = 50,
        baseline_ndcg: float = 0.3,
    ):
        """固化评估配置；样本与权重在构造时校验，评估过程只读。

        Args:
            samples: PIT 样本序列（features + 多热标签）。
            weights: 六目标 NDCG 权重，顺序与 EVENT_LABELS 对齐。
            seed: bootstrap 重采样随机种子（决定 CI 可复现性）。
            iterations: bootstrap 重采样次数。
            k: NDCG@k 的截断位置。
            min_target_samples: AUC 门禁的单目标最小样本数。
            baseline_ndcg: 无 champion 时的 NDCG 晋升阈值。

        Raises:
            ValueError: 权重个数与 EVENT_LABELS 不一致时拒绝构造。

        Note:
            仅内存操作；samples 被复制为 list，避免外部可变引用影响评估。
        """
        if len(weights) != len(EVENT_LABELS):
            raise ValueError(f"weights 必须为 {len(EVENT_LABELS)} 个")
        self.samples = list(samples)
        self.weights = np.asarray(weights, dtype=np.float64)
        self.seed = seed
        self.iterations = iterations
        self.k = k
        self.min_target_samples = min_target_samples
        self.baseline_ndcg = baseline_ndcg

    def evaluate(
        self,
        candidate: Predictor,
        champion: Predictor | None,
        candidate_label: str,
        champion_label: str | None,
    ) -> dict[str, Any]:
        """计算指标、门禁与 decision，返回可序列化 evidence dict。

        Args:
            candidate: 候选模型适配器。
            champion: 现役模型适配器；None 表示冷启动（按 baseline_ndcg 判定）。
            candidate_label: evidence 中候选的标识名（通常为文件名）。
            champion_label: evidence 中 champion 的标识名；无 champion 时为 None。

        Returns:
            dict: schema 版本、模型元数据、样本统计、per-target AUC/NDCG/
            bootstrap 指标、四项门禁与 promote/hold 决议；数值经 6 位舍入，
            键序确定，可逐字节复现。

        Note:
            纯内存评估；不写文件、不改 registry——晋升副作用只存在于
            ``promote_to_champion``。
        """
        sample_dim = int(self.samples[0].features.shape[0])
        features = np.stack([s.features for s in self.samples])
        labels = np.stack([s.labels for s in self.samples])
        user_ids = np.asarray([s.user_id for s in self.samples])

        candidate_scores = candidate.predict(features)
        champion_scores = champion.predict(features) if champion is not None else None

        gates_schema = sample_dim == candidate.meta.feature_dim
        if champion is not None:
            gates_schema = gates_schema and sample_dim == champion.meta.feature_dim

        metrics = {
            "per_target_auc": {
                candidate_label: self._per_target_auc(candidate_scores, labels)
            },
            "ndcg10": {
                candidate_label: self._overall_ndcg(user_ids, candidate_scores, labels)
            },
            "segments": self._segments(user_ids, candidate_scores, labels),
        }
        if champion is not None:
            metrics["per_target_auc"][champion_label] = self._per_target_auc(
                champion_scores, labels
            )
            metrics["ndcg10"][champion_label] = self._overall_ndcg(
                user_ids, champion_scores, labels
            )
            metrics["bootstrap"] = self._bootstrap_ndcg_delta(
                user_ids,
                candidate_scores,
                champion_scores,
                labels,
            )

        gates = {
            "schema_match": bool(gates_schema),
            "auc": self._auc_gate(candidate_scores, labels),
            "ndcg_significance": self._significance_gate(
                candidate_scores, champion_scores, user_ids, labels
            ),
            "worst_segment": self._worst_segment_gate(
                user_ids, candidate_scores, labels
            ),
        }
        gates["passed"] = bool(
            gates["schema_match"]
            and gates["auc"]
            and gates["ndcg_significance"]
            and gates["worst_segment"]
        )
        decision = "promote" if gates["passed"] else "hold"

        return {
            "schema": SCHEMA_VERSION,
            "model": {
                "candidate": candidate_label,
                "champion": champion_label,
                "feature_dim": sample_dim,
                "contract_version": candidate.meta.contract_version,
            },
            "samples": {
                "count": len(self.samples),
                "users": int(np.unique(user_ids).size),
                "dim": sample_dim,
            },
            "metrics": metrics,
            "gates": gates,
            "decision": decision,
        }

    def _per_target_auc(
        self, scores: np.ndarray, labels: np.ndarray
    ) -> dict[str, float | None]:
        """逐目标计算 AUC，样本不足的目标返回 None 表示"跳过"。

        Args:
            scores: (N, 6) 分数矩阵。
            labels: (N, 6) 多热标签矩阵。

        Returns:
            dict: 目标名到 AUC 值（或 None）的映射；正样本为 0 的目标直接取
            AUC（sklearn 约定），样本量低于 min_target_samples 且有正样本时
            记 None 以免小样本噪声误杀门禁。
        """
        result: dict[str, float | None] = {}
        for index, name in enumerate(EVENT_LABELS):
            target_labels = labels[:, index]
            if int(target_labels.sum()) > 0 and (
                len(target_labels) < self.min_target_samples
            ):
                result[name] = None
                continue
            result[name] = _auc(scores[:, index], target_labels)
        return result

    def _overall_ndcg(
        self,
        user_ids: np.ndarray,
        scores: np.ndarray,
        labels: np.ndarray,
    ) -> float:
        """按用户分桶计算加权 NDCG@k 再取宏平均。

        Args:
            user_ids: (N,) 用户标识，用于把样本切分为每用户的候选列表。
            scores: (N, 6) 分数矩阵，按权重投影为排序依据。
            labels: (N, 6) 标签矩阵，按权重投影为相关度。

        Returns:
            float: 各用户 NDCG@k 的均值；无样本时返回 0.0。
        """
        relevance = labels @ self.weights
        predictions = scores @ self.weights
        per_user = []
        for user_id in np.unique(user_ids):
            mask = user_ids == user_id
            per_user.append(_ndcg_at_k(predictions[mask], relevance[mask], self.k))
        return float(np.mean(per_user)) if per_user else 0.0

    def _segments(
        self,
        user_ids: np.ndarray,
        scores: np.ndarray,
        labels: np.ndarray,
    ) -> list[dict[str, Any]]:
        """按用户分段桶统计 NDCG@k，供 worst_segment 门禁定位退化人群。

        Args:
            user_ids: (N,) 用户标识。
            scores: (N, 6) 分数矩阵。
            labels: (N, 6) 标签矩阵。

        Returns:
            list[dict]: 按 segment 升序排列的 ``{"segment", "ndcg10"}`` 列表，
            每段值为该段所有用户 NDCG 的均值。

        Note:
            分段函数 ``_user_segment`` 决定桶边界，输出顺序确定以保证
            evidence 可逐字节复现。
        """
        relevance = labels @ self.weights
        predictions = scores @ self.weights
        segments: dict[int, list[float]] = {}
        for user_id in np.unique(user_ids):
            segment = _user_segment(int(user_id))
            mask = user_ids == user_id
            segments.setdefault(segment, []).append(
                _ndcg_at_k(predictions[mask], relevance[mask], self.k)
            )
        return [
            {"segment": segment, "ndcg10": float(np.mean(values))}
            for segment, values in sorted(segments.items())
        ]

    def _auc_gate(self, scores: np.ndarray, labels: np.ndarray) -> bool:
        """AUC 门禁：每个可评估目标的 AUC 都不得低于配置下限。

        Args:
            scores: candidate 的 (N, 6) 分数矩阵。
            labels: (N, 6) 多热标签矩阵。

        Returns:
            bool: 全部可评估目标达标返回 True；sklearn 缺失时 fail-closed 返回
            False；无正样本或样本不足的目标跳过不参与判定。
        """
        if not HAS_SKLEARN:
            return False
        for index in range(len(EVENT_LABELS)):
            target_labels = labels[:, index]
            if (
                int(target_labels.sum()) == 0
                or len(target_labels) < self.min_target_samples
            ):
                continue
            value = _auc(scores[:, index], target_labels)
            if value is None or value <= 0.5:
                return False
        return True

    def _significance_gate(
        self,
        candidate_scores: np.ndarray,
        champion_scores: np.ndarray | None,
        user_ids: np.ndarray,
        labels: np.ndarray,
    ) -> bool:
        """显著性门禁：有 champion 看 bootstrap CI 下界，无 champion 看绝对阈值。

        Args:
            candidate_scores: candidate 的 (N, 6) 分数矩阵。
            champion_scores: champion 分数矩阵；None 表示冷启动场景。
            user_ids: (N,) 用户标识（bootstrap 以用户为单位重采样）。
            labels: (N, 6) 标签矩阵。

        Returns:
            bool: 有 champion 时要求 NDCG 差值 95% CI 下界 > 0；无 champion 时
            要求整体 NDCG > baseline_ndcg 阈值。
        """
        if champion_scores is None:
            return (
                self._overall_ndcg(user_ids, candidate_scores, labels)
                > self.baseline_ndcg
            )
        delta = self._bootstrap_ndcg_delta(
            user_ids, candidate_scores, champion_scores, labels
        )
        return bool(delta["delta_ci"][0] > 0.0)

    def _worst_segment_gate(
        self,
        user_ids: np.ndarray,
        scores: np.ndarray,
        labels: np.ndarray,
    ) -> bool:
        """最差分段门禁：任何用户段的 NDCG 不得比整体低超过 0.1。

        Args:
            user_ids: (N,) 用户标识。
            scores: candidate 的 (N, 6) 分数矩阵。
            labels: (N, 6) 标签矩阵。

        Returns:
            bool: 最差段 NDCG >= 整体 NDCG - 0.1 时为 True；无分段时
            fail-closed 返回 False。防止整体均值掩盖局部人群退化。
        """
        overall = self._overall_ndcg(user_ids, scores, labels)
        segments = self._segments(user_ids, scores, labels)
        if not segments:
            return False
        worst = min(item["ndcg10"] for item in segments)
        return bool(worst >= overall - 0.1)

    def _bootstrap_ndcg_delta(
        self,
        user_ids: np.ndarray,
        candidate_scores: np.ndarray,
        champion_scores: np.ndarray,
        labels: np.ndarray,
    ) -> dict[str, Any]:
        """按 user 有放回重采样，估计 NDCG@k 差值的 95% CI（确定性）。

        Args:
            user_ids: (N,) 用户标识，重采样以用户为单位避免同用户样本跨组。
            candidate_scores / champion_scores: (N, 6) 分数矩阵。
            labels: (N, 6) 标签矩阵。

        Returns:
            dict: 含 ``delta_ci``（2.5%/97.5% 分位）、迭代次数与随机种子；
            种子固定使 CI 完全可复现，evidence 可审计。
        """
        users = np.unique(user_ids)
        rng = np.random.default_rng(self.seed)
        relevance = labels @ self.weights
        cand = candidate_scores @ self.weights
        champ = champion_scores @ self.weights
        deltas = []
        for _ in range(self.iterations):
            chosen = rng.choice(users, size=len(users), replace=True)
            cand_sum = 0.0
            champ_sum = 0.0
            for user_id in chosen:
                mask = user_ids == user_id
                cand_sum += _ndcg_at_k(cand[mask], relevance[mask], self.k)
                champ_sum += _ndcg_at_k(champ[mask], relevance[mask], self.k)
            deltas.append(cand_sum / len(chosen) - champ_sum / len(chosen))
        delta_ci = [
            float(np.percentile(deltas, 2.5)),
            float(np.percentile(deltas, 97.5)),
        ]
        return {"delta_ci": delta_ci, "iterations": self.iterations, "seed": self.seed}


def promote_to_champion(
    model_name: str,
    candidate_version: str,
    evidence_path: str,
    approved_by: str,
    feature_dim: int,
    contract_version: str | None,
) -> None:
    """门禁通过后的晋升：写入三类证据并移动 candidate alias 到 champion。

    Args:
        model_name: MLflow 注册模型名。
        candidate_version: 待晋升的候选版本号。
        evidence_path: 评估 evidence JSON 文件路径，作为离线指标证据。
        approved_by: 人工审批人标识（邮箱），必填非空。
        feature_dim: 候选模型特征维度，写入 serving 契约证据。
        contract_version: 契约版本；None 记为 coarse-v1。

    Raises:
        ValueError: ``approved_by`` 为空白时拒绝（--apply 必须显式审批）。

    Note:
        副作用：调用 mlflow_tracker 写入 promotion 标签并把 champion alias
        移动到该版本（MLflow registry 远端状态变更）。
    """
    if not approved_by.strip():
        raise ValueError("--approved-by 是 --apply 模式的必填参数")
    serving_contract_evidence = (
        f"schema:dim={feature_dim} contract={contract_version or 'coarse-v1'} "
        f"file={evidence_path}#gates.schema_match"
    )
    mlflow_tracker.mark_model_promotion_eligible(
        model_name,
        candidate_version,
        offline_metrics_evidence=f"file://{Path(evidence_path).resolve()}",
        serving_contract_evidence=serving_contract_evidence,
        approved_by=approved_by,
    )
    promoted = mlflow_tracker.promote_candidate_to_champion(model_name)
    print(f"promoted {model_name} version {promoted} to champion")


def _round(value: Any) -> Any:
    """统一浮点 6 位舍入，保证同输入输出逐字节一致。"""
    if isinstance(value, float):
        return round(value, 6)
    if isinstance(value, list):
        return [_round(item) for item in value]
    if isinstance(value, dict):
        return {key: _round(item) for key, item in value.items()}
    return value


def _parse_weights(raw: str) -> list[float]:
    """解析逗号分隔的六目标 NDCG 权重字符串。

    Args:
        raw: 形如 ``"1,1,1,0.5,1,1"`` 的权重串，顺序与 EVENT_LABELS 对齐。

    Returns:
        list[float]: 长度等于目标数的浮点权重列表。

    Raises:
        ValueError: 数值个数与 EVENT_LABELS 不一致时拒绝（防止权重错位）。
    """
    values = [float(item) for item in raw.split(",")]
    if len(values) != len(EVENT_LABELS):
        raise ValueError(f"--weights 必须为 {len(EVENT_LABELS)} 个逗号分隔数值")
    return values


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：加载样本与模型、执行门禁评估并写出 evidence JSON。

    Args:
        argv: 命令行参数；None 时使用 sys.argv（便于测试注入）。

    Returns:
        int: 进程退出码。0=评估完成（promote 或 hold 都算执行成功）；
        非 0 由 argparse/异常路径产生。

    Note:
        副作用：向 --out 写入排序键、6 位舍入的 evidence JSON；仅当
        ``--apply`` 且门禁通过时才额外触发 MLflow 晋升（远端状态变更）。
    """
    parser = argparse.ArgumentParser(
        description="离线 shadow/canary 评估与 champion 晋升门禁",
    )
    parser.add_argument("--samples", type=Path, required=True, help="PIT 样本 JSONL")
    parser.add_argument(
        "--candidate", type=Path, required=True, help="候选模型文件或 bundle 目录"
    )
    parser.add_argument(
        "--champion", type=Path, default=None, help="现有 champion（可省略=无基线）"
    )
    parser.add_argument(
        "--out", type=Path, required=True, help="evidence JSON 输出路径"
    )
    parser.add_argument(
        "--weights", type=str, default="1,1,1,0.5,1,1", help="六目标 NDCG 权重"
    )
    parser.add_argument(
        "--baseline-ndcg", type=float, default=0.3, help="无 champion 时的 NDCG 阈值"
    )
    parser.add_argument("--iterations", type=int, default=1000, help="bootstrap 次数")
    parser.add_argument("--seed", type=int, default=42, help="bootstrap 随机种子")
    parser.add_argument("--k", type=int, default=10, help="NDCG@k")
    parser.add_argument(
        "--min-target-samples", type=int, default=50, help="AUC 门禁最小样本数"
    )
    parser.add_argument("--apply", action="store_true", help="门禁通过后执行晋升")
    parser.add_argument(
        "--model-name", default="recsys-dcnv2-fine", help="MLflow 模型名"
    )
    parser.add_argument(
        "--candidate-version",
        default=None,
        help="MLflow candidate 版本（--apply 需要）",
    )
    parser.add_argument(
        "--approved-by", default=None, help="审批人标识（--apply 需要）"
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    samples = load_samples(args.samples)
    candidate = load_predictor(args.candidate)
    champion = load_predictor(args.champion) if args.champion is not None else None

    evaluator = ShadowCanaryEvaluator(
        samples,
        _parse_weights(args.weights),
        seed=args.seed,
        iterations=args.iterations,
        k=args.k,
        min_target_samples=args.min_target_samples,
        baseline_ndcg=args.baseline_ndcg,
    )
    evidence = evaluator.evaluate(
        candidate,
        champion,
        candidate_label=str(args.candidate),
        champion_label=str(args.champion) if args.champion is not None else None,
    )

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(_round(evidence), ensure_ascii=False, indent=2, sort_keys=True)
        + "\n",
        encoding="utf-8",
    )
    print(f"evidence written to {args.out}; decision={evidence['decision']}")
    for gate, passed in evidence["gates"].items():
        print(f"  gate {gate}: {passed}")

    if args.apply:
        if not evidence["gates"]["passed"]:
            print("gates not passed; no promotion")
            return 1
        version = args.candidate_version
        if version is None:
            mlflow = mlflow_tracker._ensure_mlflow()
            if mlflow is None:
                raise ValueError("MLflow 不可用，请显式提供 --candidate-version")
            try:
                version = (
                    mlflow.tracking.MlflowClient()
                    .get_model_version_by_alias(args.model_name, "candidate")
                    .version
                )
            except Exception as exc:  # MLflow 不可达或没有 candidate
                raise ValueError(
                    "无法解析 candidate 版本，请显式提供 --candidate-version"
                ) from exc
        promote_to_champion(
            args.model_name,
            str(version),
            str(args.out),
            args.approved_by or "",
            evidence["model"]["feature_dim"],
            evidence["model"]["contract_version"],
        )
    return 0 if evidence["gates"]["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
