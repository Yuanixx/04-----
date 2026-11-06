"""shadow/canary 离线评估与晋升门禁测试。

评估核心（``ShadowCanaryEvaluator``）注入伪 Predictor 即可覆盖指标/门禁/evidence 结构；
模型 bundle 的 fail-closed 校验用 ``tmp_path`` 伪造 schema/metadata 覆盖；
真实 ONNX 冒烟在模型文件存在时运行，缺失则跳过（与仓库 opt-in 约定一致）。
"""

import json
import sys
from pathlib import Path

import numpy as np
import pytest

ML_ROOT = Path(__file__).resolve().parents[3] / "ml"
if str(ML_ROOT) not in sys.path:
    sys.path.insert(0, str(ML_ROOT))

from scripts import mlflow_tracker  # noqa: E402
from scripts import shadow_canary  # noqa: E402
from scripts.baseline_data import EVENT_LABELS  # noqa: E402

DIM = 500


class FakePredictor(shadow_canary.Predictor):
    """按注入矩阵返回分数的伪模型，分数列与 EVENT_LABELS 对齐。"""

    def __init__(
        self,
        scores_fn,
        feature_dim: int = DIM,
        contract_version: str | None = "fine-hash-v1",
    ):
        """注入打分函数并伪造合规 ModelMeta。

        Args:
            scores_fn: features 矩阵到分数矩阵的纯函数。
            feature_dim: 声明的特征维度，用于触发/绕过 schema 门禁。
            contract_version: 声明的契约版本，None 表示 coarse 无版本契约。

        Note:
            仅保存引用，不做任何 I/O。
        """
        self._fn = scores_fn
        self._meta = shadow_canary.ModelMeta(
            feature_dim=feature_dim,
            contract_version=contract_version,
            model_name="fake",
        )

    def predict(self, features: np.ndarray) -> np.ndarray:
        """把输入转交注入的打分函数。

        Args:
            features: (N, dim) 特征矩阵。

        Returns:
            np.ndarray: (N, 6) 分数矩阵，列序与 EVENT_LABELS 对齐。
        """
        return self._fn(features)

    @property
    def meta(self) -> shadow_canary.ModelMeta:
        """返回构造时声明的模型元数据（维度/契约版本）。"""
        return self._meta


def make_samples(
    seed: int = 42, users: int = 10, per_user: int = 30, dim: int = DIM
) -> list[shadow_canary.Sample]:
    """合成样本：30 个用户各 30 条，标签与 features[0] 正相关，可复现。"""
    rng = np.random.default_rng(seed)
    samples = []
    for user_id in range(users):
        for offset in range(per_user):
            features = rng.normal(size=dim)
            labels = np.zeros(len(EVENT_LABELS), dtype=np.float64)
            labels[0] = 1.0 if features[0] > 0.0 else 0.0  # ctr
            labels[1] = 1.0 if features[1] > 0.6 else 0.0  # like
            samples.append(
                shadow_canary.Sample(
                    user_id=user_id,
                    note_id=user_id * per_user + offset,
                    features=features,
                    labels=labels,
                )
            )
    return samples


def build_evaluator(samples=None, **kwargs):
    """以默认权重与固定 seed 构建被测评估器。

    Args:
        samples: 样本列表，缺省用 make_samples() 合成。
        **kwargs: 透传给 ShadowCanaryEvaluator 的门禁参数（如 baseline_ndcg）。

    Returns:
        ShadowCanaryEvaluator: 可直接调用 evaluate 的评估器实例。
    """
    return shadow_canary.ShadowCanaryEvaluator(
        samples if samples is not None else make_samples(),
        shadow_canary.DEFAULT_WEIGHTS,
        seed=42,
        iterations=200,
        **kwargs,
    )


def strong_predictor(features: np.ndarray) -> np.ndarray:
    """近完美模型：按特征直接还原标签，预测与 labels 完全一致。"""
    out = np.zeros((len(features), len(EVENT_LABELS)), dtype=np.float64)
    out[:, 0] = (features[:, 0] > 0.0).astype(np.float64)
    out[:, 1] = (features[:, 1] > 0.6).astype(np.float64)
    return out


def mid_predictor(features: np.ndarray) -> np.ndarray:
    """弱信号模型：AUC 略高于 0.5，NDCG 中等。"""
    out = np.full((len(features), len(EVENT_LABELS)), 0.5, dtype=np.float64)
    out[:, 0] = 0.5 + 0.02 * features[:, 0]
    out[:, 1] = 0.5 + 0.02 * features[:, 1]
    return out


def weak_predictor(features: np.ndarray) -> np.ndarray:
    """退化模型：全部 0.5，等于随机猜测。"""
    return np.full((len(features), len(EVENT_LABELS)), 0.5, dtype=np.float64)


def make_bundle(
    tmp_path: Path,
    dim: int = DIM,
    contract: str | None = "fine-hash-v1",
    names: list[str] | None = None,
    smoke: bool = False,
    metadata_names: list[str] | None = None,
) -> Path:
    """伪造一个通过/不通过 schema 校验的 bundle 目录（只写文件，不建模型）。"""
    bundle = tmp_path / "bundle"
    bundle.mkdir(parents=True, exist_ok=True)
    schema_names = names if names is not None else [f"f{i}" for i in range(dim)]
    schema = {
        "feature_dim": dim,
        "feature_names": schema_names,
        "feature_contract_version": contract,
    }
    metadata = {
        "artifact_schema_version": "1.0",
        "feature_names": metadata_names if metadata_names is not None else schema_names,
        "feature_contract_version": contract,
        "stats": {"num_features": dim},
        "quality": {"synthetic_smoke_only": smoke},
        "model_name": "fake-dcnv2",
    }
    (bundle / "feature_schema.json").write_text(json.dumps(schema), encoding="utf-8")
    (bundle / "artifact_metadata.json").write_text(
        json.dumps(metadata), encoding="utf-8"
    )
    return bundle


def test_candidate_better_than_champion_promotes():
    """测试点：candidate 显著优于 champion 时应四门禁全过并给出 promote 决议。

    预置：强/弱两个伪模型与 300 条合成样本；步骤：evaluate 后逐项检查
    evidence 结构；预期：schema=shadow-canary-v1、样本统计正确、四个门禁与
    passed 均为 True、decision=promote、NDCG>0.5、bootstrap 置信下界>0、分段
    覆盖全部用户桶，模型元数据记录维度与契约版本。
    """
    samples = make_samples()
    evaluator = build_evaluator(samples)
    evidence = evaluator.evaluate(
        FakePredictor(strong_predictor),
        FakePredictor(weak_predictor),
        candidate_label="cand.onnx",
        champion_label="champ.onnx",
    )

    assert evidence["schema"] == "shadow-canary-v1"
    assert evidence["samples"]["count"] == 300
    assert evidence["samples"]["users"] == 10
    assert evidence["samples"]["dim"] == DIM
    assert evidence["gates"]["schema_match"] is True
    assert evidence["gates"]["auc"] is True
    assert evidence["gates"]["ndcg_significance"] is True
    assert evidence["gates"]["worst_segment"] is True
    assert evidence["gates"]["passed"] is True
    assert evidence["decision"] == "promote"
    assert evidence["metrics"]["ndcg10"]["cand.onnx"] > 0.5
    assert evidence["metrics"]["bootstrap"]["delta_ci"][0] > 0.0
    assert len(evidence["metrics"]["segments"]) >= 1
    assert all(0 <= item["segment"] <= 9 for item in evidence["metrics"]["segments"])
    assert evidence["model"]["feature_dim"] == DIM
    assert evidence["model"]["contract_version"] == "fine-hash-v1"


def test_candidate_worse_than_champion_holds(monkeypatch):
    """测试点：candidate 劣于 champion 时应 hold，且缺 --approved-by 时拒绝晋升。

    预置：弱 candidate + 强 champion，并 monkeypatch 两个晋升函数为记录哨兵；
    步骤：评估后检查决议，再以空审批人调用 promote_to_champion；预期：
    passed=False、decision=hold、置信上界<0、抛出消息含 "--approved-by" 的
    ValueError 且两个哨兵均未被调用（无副作用）。
    """
    samples = make_samples()
    evaluator = build_evaluator(samples)
    evidence = evaluator.evaluate(
        FakePredictor(weak_predictor),
        FakePredictor(strong_predictor),
        candidate_label="cand.onnx",
        champion_label="champ.onnx",
    )

    assert evidence["gates"]["passed"] is False
    assert evidence["decision"] == "hold"
    assert evidence["metrics"]["bootstrap"]["delta_ci"][1] < 0.0

    marked = []
    promoted = []
    monkeypatch.setattr(
        mlflow_tracker,
        "mark_model_promotion_eligible",
        lambda *a, **k: marked.append((a, k)),
    )
    monkeypatch.setattr(
        mlflow_tracker,
        "promote_candidate_to_champion",
        lambda name: promoted.append(name) or "2",
    )
    with pytest.raises(ValueError, match="--approved-by"):
        shadow_canary.promote_to_champion("m", "2", "ev.json", "", DIM, "fine-hash-v1")
    assert not marked and not promoted


def test_schema_mismatch_is_fail_closed(tmp_path):
    """测试点：bundle 契约任一不一致都应拒绝加载，不产生伪评估。

    预置：五种坏 bundle（维度 499、契约 fine-v0、名称与 metadata 不一致、
    synthetic_smoke_only=true、artifact_schema_version=0.9）；步骤：逐一调用
    load_predictor；预期：分别抛出消息含 维度/契约/特征名称，顺序/
    synthetic_smoke_only/artifact_schema_version 的 ValueError。fail-closed
    优先于可用性。
    """
    # 维度不对
    bad = make_bundle(tmp_path, dim=499)
    (bad / "dcnv2_model.onnx").write_bytes(b"not-an-onnx")
    with pytest.raises(ValueError, match="维度"):
        shadow_canary.load_predictor(bad)

    # fine 契约版本不对
    bad_contract = tmp_path / "bad_contract"
    bad_contract_bundle = make_bundle(bad_contract, contract="fine-v0")
    (bad_contract_bundle / "dcnv2_model.onnx").write_bytes(b"not-an-onnx")
    with pytest.raises(ValueError, match="契约"):
        shadow_canary.load_predictor(bad_contract_bundle)

    # feature_names 与 metadata 不一致
    names_dir = tmp_path / "names"
    names_bundle = make_bundle(
        names_dir,
        names=[f"x{i}" for i in range(DIM)],
        metadata_names=[f"f{i}" for i in range(DIM)],
    )
    (names_bundle / "dcnv2_model.onnx").write_bytes(b"not-an-onnx")
    with pytest.raises(ValueError, match="特征名称/顺序"):
        shadow_canary.load_predictor(names_bundle)

    # synthetic_smoke_only 拒绝加载
    smoke_dir = tmp_path / "smoke"
    smoke_bundle = make_bundle(smoke_dir, smoke=True)
    (smoke_bundle / "dcnv2_model.onnx").write_bytes(b"not-an-onnx")
    with pytest.raises(ValueError, match="synthetic_smoke_only"):
        shadow_canary.load_predictor(smoke_bundle)

    # artifact_schema_version 不支持
    legacy = tmp_path / "legacy"
    legacy_bundle = make_bundle(legacy)
    metadata_path = legacy_bundle / "artifact_metadata.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    metadata["artifact_schema_version"] = "0.9"
    metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
    (legacy_bundle / "dcnv2_model.onnx").write_bytes(b"not-an-onnx")
    with pytest.raises(ValueError, match="artifact_schema_version"):
        shadow_canary.load_predictor(legacy_bundle)


def test_without_champion_requires_baseline_ndcg():
    """测试点：无 champion 时应按 --baseline-ndcg 阈值判定晋升与否。

    预置：同一 candidate 分别配 0.99 与 0.0 两个基线阈值；步骤：两次评估；
    预期：高阈值下 ndcg_significance=False 且 hold，低阈值下 promote。保证
    冷启动（无在服模型）场景仍有客观门禁。
    """
    samples = make_samples()
    evaluator = build_evaluator(samples, baseline_ndcg=0.99)
    evidence = evaluator.evaluate(
        FakePredictor(mid_predictor),
        None,
        candidate_label="cand.onnx",
        champion_label=None,
    )
    assert evidence["gates"]["ndcg_significance"] is False
    assert evidence["decision"] == "hold"

    evaluator = build_evaluator(samples, baseline_ndcg=0.0)
    evidence = evaluator.evaluate(
        FakePredictor(mid_predictor),
        None,
        candidate_label="cand.onnx",
        champion_label=None,
    )
    assert evidence["decision"] == "promote"


def test_deterministic_evidence_bytes():
    """测试点：同输入同 seed 的 evidence 序列化后应逐字节一致。

    预置：两组完全相同的样本与模型；步骤：独立评估两次后以排序键 JSON 比较；
    预期：字符串相等。防止时间戳/随机数泄漏进证据文件破坏可审计性。
    """
    samples = make_samples()
    first = build_evaluator(samples).evaluate(
        FakePredictor(strong_predictor),
        FakePredictor(weak_predictor),
        candidate_label="cand.onnx",
        champion_label="champ.onnx",
    )
    second = build_evaluator(samples).evaluate(
        FakePredictor(strong_predictor),
        FakePredictor(weak_predictor),
        candidate_label="cand.onnx",
        champion_label="champ.onnx",
    )

    def dump(v):
        """把评估结果按排序键序列化为确定字符串，用于逐字节比较。"""
        return json.dumps(shadow_canary._round(v), ensure_ascii=False, sort_keys=True)

    assert dump(first) == dump(second)


def test_coarse_contract_only_ctr_scores():
    """测试点：50D coarse 契约（无版本号）应可评估且元数据如实记录。

    预置：feature_dim=50、contract_version=None 的伪模型与对应维度样本；步骤：
    以无 champion 模式评估；预期：evidence.model 记录 dim=50、契约版本为
    None。锁定 coarse/candidate 双契约共存的评估入口。
    """
    samples = make_samples(dim=50)
    evaluator = build_evaluator(samples)
    coarse = FakePredictor(
        lambda features: np.zeros((len(features), len(EVENT_LABELS)), dtype=np.float64),
        feature_dim=50,
        contract_version=None,
    )
    evidence = evaluator.evaluate(
        coarse,
        None,
        candidate_label="coarse.json",
        champion_label=None,
    )
    assert evidence["model"]["feature_dim"] == 50
    assert evidence["model"]["contract_version"] is None


def test_auc_skips_targets_without_positive_labels():
    """测试点：正负样本不足的 target 应在 AUC 门禁中跳过而非判失败。

    预置：仅 ctr 有正标签的样本 + min_target_samples=200（远超样本量）；步骤：
    评估后检查 per_target_auc 与门禁；预期：like 的 AUC 为 None 且 auc 门禁
    仍为 True。防止稀有目标因样本不足误杀整体晋升。
    """
    rng = np.random.default_rng(7)
    samples = []
    for user_id in range(5):
        for offset in range(20):
            features = rng.normal(size=DIM)
            labels = np.zeros(len(EVENT_LABELS), dtype=np.float64)
            labels[0] = 1.0 if features[0] > 0.0 else 0.0
            samples.append(
                shadow_canary.Sample(
                    user_id=user_id,
                    note_id=user_id * 20 + offset,
                    features=features,
                    labels=labels,
                )
            )
    evidence = build_evaluator(samples, min_target_samples=200).evaluate(
        FakePredictor(strong_predictor),
        None,
        candidate_label="cand.onnx",
        champion_label=None,
    )
    assert evidence["metrics"]["per_target_auc"]["cand.onnx"]["like"] is None
    assert evidence["gates"]["auc"] is True


def test_real_dcnv2_onnx_smoke():
    """测试点：真实 DCN-V2 bundle（本机可选）应可加载并输出合规分数。

    预置：models/integration/dcnv2 下的真实 ONNX 与 onnxruntime；步骤：加载
    predictor 后对 100×500 随机特征推理；预期：feature_dim=500、输出形状
    (100,6) 且全部有限。制品缺失或运行时未安装时跳过。
    """
    bundle = ML_ROOT / "models" / "integration" / "dcnv2"
    model_file = bundle / "dcnv2_model.onnx"
    if not model_file.exists() or not shadow_canary.HAS_ONNX:
        pytest.skip("真实 DCN-V2 ONNX 制品不存在或 onnxruntime 未安装")

    predictor = shadow_canary.load_predictor(bundle)
    assert predictor.meta.feature_dim == 500
    rng = np.random.default_rng(3)
    features = rng.normal(size=(100, 500))
    scores = predictor.predict(features)
    assert scores.shape == (100, len(EVENT_LABELS))
    assert np.isfinite(scores).all()
