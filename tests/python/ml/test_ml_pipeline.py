"""ML 管线契约与可选真实工件验收。

默认测试检查 50/500 维特征、路径展开、确定性清洗和可选依赖导入；``ML_INTEGRATION_MODELS_DIR``
未设置或缺少文件时相关用例会 skip。测试不启动服务、不访问外部网络，也不证明线上延迟或数据许可。
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ML_ROOT = Path(__file__).resolve().parents[3] / "ml"
sys.path.insert(0, str(ML_ROOT))


class TestFeatureDims:
    """验证版本化粗排/精排维度与 manifest 路径展开，不依赖真实模型工件。"""

    def test_coarse_dim_is_50(self):
        """测试点：coarse-v1 维度常量应锁定 50。

        预置：直接读取 baseline_data 常量；步骤：等值断言；预期：等于 50。
        防止训练侧与 Java 在线侧特征错位。
        """
        from scripts.baseline_data import COARSE_DIM

        assert COARSE_DIM == 50

    def test_coarse_feature_names_len(self):
        """测试点：特征名称数量应与维度常量一致。

        预置：读取名称列表与维度常量；步骤：长度比较；预期：相等。保证索引
        能被 schema 完整解释，无匿名或多余特征。
        """
        from scripts.baseline_data import COARSE_FEATURE_NAMES, COARSE_DIM

        assert len(COARSE_FEATURE_NAMES) == COARSE_DIM

    def test_manifest_dataset_root_expands_environment(self, tmp_path, monkeypatch):
        """测试点：manifest 中的 ${VAR} 路径应展开到环境变量指向的根目录。

        预置：RECSYS_DATA_ROOT 指向临时目录；步骤：以模板字符串调用
        _safe_dataset_root；预期：解析结果为 tmp/movielens 的绝对路径且不触碰
        外部文件系统。
        """
        from scripts.dataset_import import _safe_dataset_root

        monkeypatch.setenv("RECSYS_DATA_ROOT", str(tmp_path))
        resolved = _safe_dataset_root(tmp_path, "${RECSYS_DATA_ROOT}/movielens")
        assert resolved == (tmp_path / "movielens").resolve()


def _integration_models_dir() -> Path:
    """读取可选真实工件目录；未配置时以 pytest skip 标记而非伪造通过。"""
    configured = os.environ.get("ML_INTEGRATION_MODELS_DIR")
    if not configured:
        pytest.skip(
            "set ML_INTEGRATION_MODELS_DIR to test prebuilt real model artifacts"
        )
    return Path(configured)


def _integration_model_dir(name: str, required_file: str) -> Path:
    """解析指定模型子目录并检查关键制品，缺失时跳过可选集成测试。"""
    model_dir = _integration_models_dir() / name
    if not (model_dir / required_file).is_file():
        pytest.skip(
            f"integration artifact is not provisioned: {model_dir / required_file}"
        )
    return model_dir


class TestModelsExist:
    """检查 XGBoost/DCN-V2 真实制品的 schema、元数据和非 smoke 标记。"""

    def test_xgb_artifact_contract(self):
        """测试点：真实 XGBoost 工件应声明 50D、schema 1.0 且非合成 smoke。

        预置：ML_INTEGRATION_MODELS_DIR 下已准备的 xgb 工件（缺失则 skip）；
        步骤：解析 feature_schema 与 artifact_metadata；预期：feature_dim=50、
        artifact_schema_version=1.0、synthetic_smoke_only=False。
        """
        import json

        model_dir = _integration_model_dir("xgb", "coarse_model.json")
        schema = json.loads(
            (model_dir / "feature_schema.json").read_text(encoding="utf-8")
        )
        metadata = json.loads(
            (model_dir / "artifact_metadata.json").read_text(encoding="utf-8")
        )
        assert schema["feature_dim"] == 50
        assert metadata["artifact_schema_version"] == "1.0"
        assert metadata["quality"]["synthetic_smoke_only"] is False

    def test_dcnv2_artifact_contract(self):
        """测试点：真实 DCN-V2 工件应声明 500D 并携带六目标标签元数据。

        预置：集成目录下已准备的 dcnv2 工件（缺失则 skip）；步骤：解析 schema
        与 metadata；预期：feature_dim=500、label_names 长度 6、非 smoke 标记。
        """
        import json

        model_dir = _integration_model_dir("dcnv2", "dcnv2_model.onnx")
        schema = json.loads(
            (model_dir / "feature_schema.json").read_text(encoding="utf-8")
        )
        metadata = json.loads(
            (model_dir / "artifact_metadata.json").read_text(encoding="utf-8")
        )
        assert schema["feature_dim"] == 500
        assert len(metadata["label_names"]) == 6
        assert metadata["quality"]["synthetic_smoke_only"] is False


class TestXgbInference:
    """在可选真实 XGBoost 工件上检查输入输出形状与概率范围。"""

    def test_coarse_predict_shape(self):
        """测试点：真实 XGBoost 模型对 3×50 输入应输出 3 个 [0,1] 概率。

        预置：集成 xgb 工件（缺失则 skip）与固定形状随机输入；步骤：加载
        Booster 推理；预期：分数 shape=(3,) 且全部落在 [0,1]。只验证接口契约，
        不评价离线质量。
        """
        xgb = pytest.importorskip("xgboost")
        model = xgb.Booster()
        model_dir = _integration_model_dir("xgb", "coarse_model.json")
        model.load_model(model_dir / "coarse_model.json")
        X = np.random.rand(3, 50).astype(np.float32)
        scores = model.predict(
            xgb.DMatrix(X, feature_names=[f"f{i}" for i in range(50)])
        )
        assert scores.shape == (3,)
        assert all(0 <= s <= 1 for s in scores)


class TestDcnv2Inference:
    """在可选 ONNX 工件上确认六个精排输出和 batch 维度契约。"""

    def test_fine_predict_shape(self):
        """测试点：真实 ONNX 模型对 2×500 输入应返回六个 (2,) 输出张量。

        预置：集成 dcnv2 工件（缺失则 skip）；步骤：创建 InferenceSession 推理；
        预期：输出个数 6（对应六目标）、首个输出 shape=(2,)。锁定 batch 维度
        与多目标输出契约。
        """
        ort = pytest.importorskip("onnxruntime")
        model_dir = _integration_model_dir("dcnv2", "dcnv2_model.onnx")
        session = ort.InferenceSession(str(model_dir / "dcnv2_model.onnx"))
        X = np.random.rand(2, 500).astype(np.float32)
        outs = session.run(None, {session.get_inputs()[0].name: X})
        assert len(outs) == 6
        assert outs[0].shape == (2,)


class TestFaiss:
    """验证确定性 embedding 与可选 FAISS 索引的最小检索闭环。"""

    def test_synthetic_embedding_is_deterministic_and_normalized(self):
        """测试点：同一 ID 的合成向量应维度固定且近似单位范数。

        预置：ID=42；步骤：生成向量后检查形状与 L2 范数；预期：shape=(DIM,)
        且范数与 1 偏差 <1e-5。归一化是内积检索排序正确性的前提。
        """
        sys.path.insert(0, str(ML_ROOT / "scripts"))
        from faiss_hnsw_baseline import synthetic_embedding, DIM

        vec = synthetic_embedding(42)
        assert vec.shape == (DIM,)
        assert abs(np.linalg.norm(vec) - 1.0) < 1e-5

    def test_build_and_search_synthetic(self):
        """测试点：合成索引的 top-k 检索应返回 k 条且首命中为查询自身。

        预置：ID 1..20 的临时索引（faiss 缺失则 skip）；步骤：build 后以
        synthetic_embedding(1) 检索 top-5；预期：返回 5 条且第一名 ID=1。
        验证建索引-检索最小闭环。
        """
        sys.path.insert(0, str(ML_ROOT / "scripts"))
        from faiss_hnsw_baseline import faiss, build_index, search, synthetic_embedding

        if faiss is None:
            pytest.skip("faiss-cpu is optional")
        ids = list(range(1, 21))
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as tmp:
            build_index(ids, index_dir=tmp)
            hits = search(synthetic_embedding(1), top_k=5, index_dir=tmp)
            assert len(hits) == 5
            assert hits[0][0] == 1  # 自己最相似


class TestMlflowTracker:
    """只验证 MLflow tracker 的公共函数可导入，不启动真实 tracking server。"""

    def test_tracker_importable(self):
        """测试点：MLflow tracker 三个核心入口在任何依赖环境下都应可导入。

        预置：required/optional 依赖的默认环境；步骤：导入并检查 callable；
        预期：start_run/log_params/log_metrics 均可调用。防止可选依赖缺失时
        静默破坏训练脚本的 import 链。
        """
        from scripts.mlflow_tracker import start_run, log_params, log_metrics

        assert callable(start_run)
        assert callable(log_params)
        assert callable(log_metrics)


def _run_cleaner(
    script: str,
    env_name: str,
    raw_dir: Path,
    output_dir: Path,
    *,
    hash_seed: str,
) -> dict[str, bytes]:
    """以指定 PYTHONHASHSEED 运行清洗脚本并读取输出字节，供确定性比较。

    子进程隔离真实 CLI；脚本失败由 ``check=True`` 传播，函数不修改仓库文件。
    """
    env = os.environ.copy()
    env[env_name] = str(output_dir)
    raw_env = env_name.replace("CLEAN_OUT", "RAW")
    env[raw_env] = str(raw_dir)
    env["PYTHONHASHSEED"] = hash_seed
    subprocess.run(
        [sys.executable, str(ML_ROOT / "scripts" / script)],
        cwd=ML_ROOT,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    return {path.name: path.read_bytes() for path in sorted(output_dir.iterdir())}


class TestDeterministicCleaners:
    """确认 MovieLens/KuaiRec 清洗产物不受哈希种子和运行时间影响。"""

    def test_movielens_clean_is_byte_deterministic(self, tmp_path):
        """测试点：MovieLens 清洗产物在不同 PYTHONHASHSEED 下应逐字节一致。

        预置：最小 ratings/movies/空 tags CSV；步骤：以 seed=1 与 seed=999 各跑
        一次子进程清洗并比较全部输出字节；预期：完全一致、stats.json 含
        pipeline_schema_version 且无 created_at 时间戳、无 CRLF、density/
        sparsity 在 [0,1]。确定性是可复现训练的前提。
        """
        import pandas as pd

        raw = tmp_path / "movielens-raw"
        raw.mkdir()
        pd.DataFrame(
            [
                {"userId": 1, "movieId": 10, "rating": 5.0, "timestamp": 100},
                {"userId": 2, "movieId": 11, "rating": 3.0, "timestamp": 200},
            ]
        ).to_csv(raw / "ratings.csv", index=False)
        pd.DataFrame(
            [
                {"movieId": 10, "title": "A", "genres": "Action|Drama"},
                {"movieId": 11, "title": "B", "genres": "Comedy"},
            ]
        ).to_csv(raw / "movies.csv", index=False)
        pd.DataFrame(columns=["userId", "movieId", "tag", "timestamp"]).to_csv(
            raw / "tags.csv", index=False
        )
        output = tmp_path / "movielens-output"

        first = _run_cleaner(
            "clean_movielens.py",
            "RECSYS_MOVIELENS_CLEAN_OUT_DIR",
            raw,
            output,
            hash_seed="1",
        )
        second = _run_cleaner(
            "clean_movielens.py",
            "RECSYS_MOVIELENS_CLEAN_OUT_DIR",
            raw,
            output,
            hash_seed="999",
        )
        assert first == second
        assert b'"pipeline_schema_version": "1.0"' in first["stats.json"]
        assert b'"created_at"' not in first["stats.json"]
        assert all(b"\r\n" not in content for content in first.values())
        stats = json.loads(first["stats.json"])
        assert 0.0 <= stats["density"] <= 1.0
        assert 0.0 <= stats["sparsity"] <= 1.0

    def test_kuairec_clean_is_byte_deterministic(self, tmp_path):
        """测试点：KuaiRec 清洗产物重复运行应逐文件字节一致。

        预置：最小 small_matrix 与 item_categories CSV；步骤：两个 hash seed
        各跑一次子进程清洗并比较；预期：字节一致、stats.json 无时间戳、LF 行
        尾、密度/稀疏度合法。锁定清洗层可复现性。
        """
        import pandas as pd

        raw = tmp_path / "kuairec-raw"
        raw.mkdir()
        pd.DataFrame(
            [
                {
                    "user_id": 1,
                    "video_id": 10,
                    "play_duration": 4000,
                    "video_duration": 5000,
                    "time": "00:00:00",
                    "date": 20200101,
                    "timestamp": 100,
                    "watch_ratio": 0.8,
                },
                {
                    "user_id": 2,
                    "video_id": 11,
                    "play_duration": 2000,
                    "video_duration": 5000,
                    "time": "00:00:01",
                    "date": 20200101,
                    "timestamp": 200,
                    "watch_ratio": 0.4,
                },
            ]
        ).to_csv(raw / "small_matrix.csv", index=False)
        pd.DataFrame(
            [
                {"video_id": 10, "feat": "[1, 2]"},
                {"video_id": 11, "feat": "[3]"},
            ]
        ).to_csv(raw / "item_categories.csv", index=False)
        output = tmp_path / "kuairec-output"

        first = _run_cleaner(
            "clean_kuairec.py",
            "RECSYS_KUAIREC_CLEAN_OUT_DIR",
            raw,
            output,
            hash_seed="1",
        )
        second = _run_cleaner(
            "clean_kuairec.py",
            "RECSYS_KUAIREC_CLEAN_OUT_DIR",
            raw,
            output,
            hash_seed="999",
        )
        assert first == second
        assert b'"pipeline_schema_version": "1.0"' in first["stats.json"]
        assert b'"created_at"' not in first["stats.json"]
        assert all(b"\r\n" not in content for content in first.values())
        stats = json.loads(first["stats.json"])
        assert 0.0 <= stats["density"] <= 1.0
        assert 0.0 <= stats["sparsity"] <= 1.0
