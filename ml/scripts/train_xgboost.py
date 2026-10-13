"""训练并导出 50 维 ``coarse-v1`` XGBoost 基线。

标签是字面点击行为（``label_ctr`` 或 ``click`` 事件）。主切分按时间顺序取 80/20；确定性切分
仅用于 smoke 验收。验证集的特征聚合只在 cutoff 之前的训练行上拟合。``auc_ctr`` 是逐点
ROC AUC；``ndcg_at_10`` 把整个验证数据帧视作一张全局排序表计算，不按用户或请求分组，
因此不能将其表述为线上 feed NDCG。
训练导出包含 50 维 feature_schema、模型 JSON 和质量元数据；验证统计只来自 cutoff 之前的
样本，避免时间泄漏。smoke_test 仅用于管线验收并标记 synthetic，不能替代真实数据质量门禁。
目标目录按版本写入，输入契约、依赖或序列化错误都会使命令非零退出。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Sequence

import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.metrics import ndcg_score, roc_auc_score

from scripts.baseline_data import (
    COARSE_CONTRACT_VERSION,
    COARSE_DIM,
    COARSE_FEATURE_NAMES,
    DEFAULT_SEED,
    DEFAULT_VAL_RATIO,
    MetadataArgs,
    build_coarse_feature_frame,
    deterministic_split,
    load_or_create_interactions,
    time_based_split,
    validate_interactions,
    write_metadata,
)
from scripts.dataset_import import import_dataset
from scripts.mlflow_tracker import tracked_run, log_params, log_metrics, log_model

# 基线超参数是否合适取决于数据集；它们会写入每个 artifact 以便复现。
XGB_MAX_DEPTH = 6
XGB_LR = 0.1
XGB_SUBSAMPLE = 0.9
XGB_COLSAMPLE = 0.9
XGB_EARLY_STOPPING = 20
XGB_FEATURE_NAME_PREFIX = "f"  # 序列化 booster 与 Serving 都使用 f0..f49。


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="训练 XGBoost 粗排基线模型")
    parser.add_argument("--interactions", type=Path, help="规范交互 CSV 路径")
    parser.add_argument("--manifest", type=Path, help="数据集 manifest JSON 路径")
    parser.add_argument("--dataset-id", help="--interactions 的稳定数据集标识")
    parser.add_argument("--output-dir", type=Path, default=Path("models/xgb"))
    parser.add_argument("--version", default="local-baseline")
    parser.add_argument("--min-rows", type=int, default=100)
    parser.add_argument("--num-boost-round", type=int, default=200)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument(
        "--smoke-test", action="store_true", help="生成合成数据跑冒烟测试"
    )
    return parser.parse_args(argv)


def load_data(args: argparse.Namespace) -> tuple[pd.DataFrame, str, bool]:
    """按命令行参数加载交互数据，优先级 manifest > 交互 csv > smoke 合成数据。"""
    if args.manifest:
        import_result = import_dataset(
            args.manifest, args.output_dir / "imported_dataset"
        )
        dataset_id = f"{import_result.dataset_id}/{import_result.variant}"
        return pd.read_csv(import_result.interactions_path), dataset_id, False
    if args.interactions:
        dataset_id = args.dataset_id or str(args.interactions)
        return (
            load_or_create_interactions(
                args.interactions, min_rows=args.min_rows, seed=args.seed
            ),
            dataset_id,
            False,
        )
    if args.smoke_test:
        smoke_path = args.output_dir / "synthetic_smoke_interactions.csv"
        return (
            load_or_create_interactions(
                smoke_path, min_rows=args.min_rows, seed=args.seed
            ),
            "synthetic_smoke",
            True,
        )
    raise ValueError("请指定 --interactions/--manifest，或者加 --smoke-test 跑冒烟测试")


def prepare_coarse_features(
    interactions: pd.DataFrame,
    stats_source: pd.DataFrame | None = None,
) -> tuple[np.ndarray, np.ndarray, list[str]]:
    """构造 50D 粗排特征和 click-through 标签。

    曝光级 ``label_ctr`` 优先；旧事件日志只把显式 ``click`` 视为点击，like 等互动不会被
    重标为 click。``stats_source`` 允许调用方仅用时间切点前的行拟合聚合，防止泄漏。
    """
    data = validate_interactions(interactions, min_rows=1)
    features = build_coarse_feature_frame(data, stats_source=stats_source)
    matrix = features[COARSE_FEATURE_NAMES].to_numpy(dtype=np.float32)

    if "label_ctr" in data.columns:
        labels = data["label_ctr"].astype(np.float32).to_numpy()
    else:
        labels = (data["event_type"] == "click").astype(np.float32).to_numpy()

    if matrix.shape[1] != COARSE_DIM:
        raise ValueError(f"粗排特征必须是 {COARSE_DIM} 维，现在是 {matrix.shape[1]} 维")
    return matrix, labels, list(COARSE_FEATURE_NAMES)


def _split_train_val(
    interactions: pd.DataFrame,
    n_rows: int,
    seed: int,
    allow_deterministic_fallback: bool,
) -> tuple[np.ndarray, np.ndarray]:
    """优先返回时间顺序切分索引；只有 smoke 模式显式允许时才确定性回退。

    Args:
        interactions: 规范交互 DataFrame，供时间切分使用。
        n_rows: 总行数，回退切分时需要。
        seed: 回退切分的随机种子。
        allow_deterministic_fallback: 仅 smoke 模式为 True。

    Returns:
        tuple[np.ndarray, np.ndarray]: (训练索引, 验证索引)。

    Raises:
        ValueError: 时间轴不可切分且未允许回退时原样传播——真实训练
            不允许把无时间语义的随机切分伪装成时间外推。
    """
    try:
        return time_based_split(interactions, val_ratio=DEFAULT_VAL_RATIO)
    except ValueError:
        if not allow_deterministic_fallback:
            raise
        return deterministic_split(n_rows, val_ratio=DEFAULT_VAL_RATIO, seed=seed)


def train(
    features: np.ndarray,
    labels: np.ndarray,
    interactions: pd.DataFrame,
    num_boost_round: int,
    seed: int,
    split_indices: tuple[np.ndarray, np.ndarray] | None = None,
) -> tuple[xgb.Booster, dict[str, float], np.ndarray, np.ndarray]:
    """返回 booster、验证指标和精确行索引切分。

    NDCG@10 把整个验证帧当成一个 query，是管线回归指标而不是按用户分组的线上排序估计。
    """
    train_idx, val_idx = split_indices or _split_train_val(
        interactions,
        len(features),
        seed,
        allow_deterministic_fallback=False,
    )

    feature_names = [f"{XGB_FEATURE_NAME_PREFIX}{i}" for i in range(COARSE_DIM)]
    dtrain = xgb.DMatrix(
        features[train_idx], label=labels[train_idx], feature_names=feature_names
    )
    dval = xgb.DMatrix(
        features[val_idx], label=labels[val_idx], feature_names=feature_names
    )

    params = {
        "objective": "binary:logistic",
        "eval_metric": "logloss",
        "max_depth": XGB_MAX_DEPTH,
        "eta": XGB_LR,
        "subsample": XGB_SUBSAMPLE,
        "colsample_bytree": XGB_COLSAMPLE,
        "seed": seed,
        "verbosity": 0,
    }

    model = xgb.train(
        params,
        dtrain,
        num_boost_round=num_boost_round,
        evals=[(dval, "val")],
        early_stopping_rounds=XGB_EARLY_STOPPING,
        verbose_eval=False,
    )

    val_preds = model.predict(dval)
    val_labels = labels[val_idx]

    if np.unique(val_labels).size < 2:
        auc = 0.5
    else:
        auc = float(roc_auc_score(val_labels, val_preds))
        if not np.isfinite(auc):
            auc = 0.5

    try:
        ndcg = float(ndcg_score([val_labels], [val_preds], k=10))
    except ValueError:
        ndcg = 0.0

    metrics = {
        "auc_ctr": round(auc, 8),
        "ndcg_at_10": round(ndcg, 8),
        "best_iteration": int(model.best_iteration),
        "validation_rows": float(len(val_idx)),
        "train_rows": float(len(train_idx)),
    }

    log_params(
        {
            "model_type": "xgboost",
            "max_depth": XGB_MAX_DEPTH,
            "learning_rate": XGB_LR,
            "subsample": XGB_SUBSAMPLE,
            "colsample_bytree": XGB_COLSAMPLE,
            "num_boost_round": num_boost_round,
            "early_stopping_rounds": XGB_EARLY_STOPPING,
            "seed": seed,
            "feature_dim": COARSE_DIM,
        }
    )
    log_metrics(metrics)

    return model, metrics, train_idx, val_idx


def export(
    model: xgb.Booster,
    interactions: pd.DataFrame,
    output_dir: Path,
    feature_names: list[str],
    metrics: dict[str, float],
    version: str,
    dataset_id: str,
    smoke_test: bool,
    num_boost_round: int,
    seed: int,
) -> Path:
    """导出模型、特征 schema、训练数据和元数据，返回 metadata 路径。

    Args:
        model: 训练完成的 XGBoost Booster。
        interactions: 规范交互 DataFrame，将随制品一起导出供溯源。
        output_dir: 制品输出目录，不存在时创建。
        feature_names: 与模型输入对齐的 50 维特征名。
        metrics: 验证指标，写入 metadata。
        version: 模型版本号。
        dataset_id: 数据集标识。
        smoke_test: 是否为 smoke 产物（影响 quality 标记）。
        num_boost_round: 提升轮数，写入 params。
        seed: 随机种子，写入 params。

    Returns:
        Path: artifact_metadata.json 的路径。

    Note:
        副作用：向 output_dir 写入 coarse_model.json、feature_schema.json、
        training_interactions.csv 与 metadata 文件（覆盖同名文件）。
    """
    output_dir.mkdir(parents=True, exist_ok=True)

    model_path = output_dir / "coarse_model.json"
    model.save_model(model_path)

    feature_schema_path = output_dir / "feature_schema.json"
    feature_schema_path.write_text(
        json.dumps(
            {
                "feature_contract_version": COARSE_CONTRACT_VERSION,
                "feature_dim": COARSE_DIM,
                "feature_names": feature_names,
                "serving_endpoint": "/v1/predict/coarse",
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    interactions_path = output_dir / "training_interactions.csv"
    validate_interactions(interactions).to_csv(interactions_path, index=False)

    return write_metadata(
        MetadataArgs(
            output_dir=output_dir,
            model_name="baseline_xgboost_coarse",
            version=version,
            dataset_path=interactions_path,
            feature_names=feature_names,
            metrics=metrics,
            artifact_files=[
                model_path.name,
                feature_schema_path.name,
                interactions_path.name,
            ],
            artifacts={
                "serving_model": model_path.name,
                "feature_schema": feature_schema_path.name,
            },
            dataset={"dataset_id": dataset_id},
            stats={
                "num_interactions": int(len(interactions)),
                "num_features": COARSE_DIM,
            },
            quality={
                "synthetic": bool(smoke_test),
                "synthetic_smoke_only": bool(smoke_test),
                "warnings": ["这是 smoke 测试模型，只能测管线通不通"]
                if smoke_test
                else [],
            },
            config={
                "num_boost_round": num_boost_round,
                "seed": seed,
                "max_depth": XGB_MAX_DEPTH,
                "early_stopping_rounds": XGB_EARLY_STOPPING,
                "label_contract": "click_or_label_ctr",
                "feature_statistics_scope": "pre_cutoff_training_rows",
            },
        )
    )


def train_baseline_xgboost(
    interactions: pd.DataFrame,
    output_dir: Path | str,
    version: str,
    dataset_id: str,
    smoke_test: bool = False,
    num_boost_round: int = 200,
    seed: int = DEFAULT_SEED,
) -> Path:
    """训练 XGBoost 粗排基线并导出完整制品（prepare → train → export）。

    Args:
        interactions: 规范交互 DataFrame，至少 2 行。
        output_dir: 制品输出目录。
        version: 模型版本号。
        dataset_id: 数据集标识。
        smoke_test: True 时允许确定性切分回退并缩减训练规模。
        num_boost_round: 提升轮数。
        seed: 随机种子。

    Returns:
        Path: artifact_metadata.json 路径；同目录含模型与特征 schema。

    Raises:
        ValueError: 交互数据不满足规范校验或时间轴不可切分且为真实训练。

    Note:
        副作用：向 output_dir 写入制品文件；MLflow tracked_run 激活时
        额外记录 params/metrics/artifacts。
    """
    output_dir = Path(output_dir)
    with tracked_run("xgb_coarse", version):
        data = validate_interactions(interactions, min_rows=2)
        split_indices = _split_train_val(
            data,
            len(data),
            seed,
            allow_deterministic_fallback=smoke_test,
        )
        train_idx, _ = split_indices
        feature_history = data.iloc[train_idx]
        features, labels, feature_names = prepare_coarse_features(
            data,
            stats_source=feature_history,
        )
        model, metrics, _, _ = train(
            features,
            labels,
            data,
            num_boost_round,
            seed,
            split_indices=split_indices,
        )
        metadata_path = export(
            model=model,
            interactions=interactions,
            output_dir=output_dir,
            feature_names=feature_names,
            metrics=metrics,
            version=version,
            dataset_id=dataset_id,
            smoke_test=smoke_test,
            num_boost_round=num_boost_round,
            seed=seed,
        )
        log_model(
            model=model,
            model_name="recsys-xgb-coarse",
            model_dir=output_dir,
            metrics=metrics,
            params={
                "dataset_id": dataset_id,
                "feature_dim": COARSE_DIM,
                "synthetic_smoke_only": smoke_test,
            },
            register=not smoke_test,
            synthetic_smoke_only=smoke_test,
            tags={"dataset_id": dataset_id, "feature_dim": COARSE_DIM},
        )
        return metadata_path


def main(argv: Sequence[str] | None = None) -> None:
    """命令行入口，串起来：解析参数 → 加载数据 → 训 → 导出。"""
    args = parse_args(argv)
    np.random.seed(args.seed)
    interactions, dataset_id, smoke_test = load_data(args)
    metadata_path = train_baseline_xgboost(
        interactions=interactions,
        output_dir=args.output_dir,
        version=args.version,
        dataset_id=dataset_id,
        smoke_test=smoke_test,
        num_boost_round=args.num_boost_round,
        seed=args.seed,
    )
    print(f"XGBoost 粗排模型训练完成，元数据: {metadata_path}")


if __name__ == "__main__":
    main()
