"""在加权交互数据上训练仅使用 CPU 的 TruncatedSVD 召回基线。

工件包含经过 L2 归一化并补齐到 128 维 pgvector 契约的用户/物品向量，以及确定性的双向 ID
映射。评估器每次以一个留出正样本对全部已知物品打分；在该协议下，``hit_rate_at_k`` 与
``recall_at_k`` 有意保持相同。评估不会过滤训练集正样本，也不衡量每用户多正样本召回率。
输入先通过 canonical interaction 校验；时间切分保证验证行晚于训练 cutoff，并仅用训练侧
统计拟合特征。输出映射和 128 维向量可幂等覆盖目标目录；数据为空、维度不足或 MLflow
写入失败时训练失败，不生成部分模型。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Sequence, TypedDict

import numpy as np
import pandas as pd
from scipy.sparse import coo_matrix, csr_matrix
from sklearn.decomposition import TruncatedSVD

from scripts.baseline_data import (
    DEFAULT_SEED,
    DEFAULT_VAL_RATIO,
    EMBEDDING_DIM,
    EVENT_LABELS,
    EVENT_WEIGHTS,
    MetadataArgs,
    build_baseline_artifacts,
    deterministic_split,
    load_or_create_interactions,
    select_positive_interactions,
    time_based_split,
    validate_interactions,
    write_metadata,
)
from scripts.dataset_import import import_dataset
from scripts.mlflow_tracker import log_metrics, log_model, log_params, tracked_run


# SVD 超参数
SVD_N_ITER = 7
DEFAULT_EVAL_K = 10


class EncodedInteractions(TypedDict):
    """编码结果的五键契约；``data`` 是校验后的交互 DataFrame。"""

    user_to_index: dict[str, int]
    note_to_index: dict[str, int]
    index_to_user: dict[int, str]
    index_to_note: dict[int, str]
    data: pd.DataFrame


def build_interaction_matrix(
    interactions: pd.DataFrame,
    user_to_index: dict[str, int],
    note_to_index: dict[str, int],
) -> csr_matrix:
    """构建加权稀疏用户-物品交互矩阵，不同事件类型按权重累加。
    同一个用户对同一个笔记多次交互会累加权重，置信度更高。
    """
    data = validate_interactions(interactions, min_rows=1)
    weights = (
        data["event_type"].map(EVENT_WEIGHTS).fillna(0.05).to_numpy(dtype=np.float64)
    )
    user_idx = data["user_id"].astype(str).map(user_to_index).to_numpy(dtype=np.int64)
    note_idx = data["note_id"].astype(str).map(note_to_index).to_numpy(dtype=np.int64)
    n_users = len(user_to_index)
    n_notes = len(note_to_index)
    return coo_matrix(
        (weights, (user_idx, note_idx)),
        shape=(n_users, n_notes),
    ).tocsr()


def factorize_matrix(
    matrix: csr_matrix,
    embedding_dim: int,
    seed: int,
) -> tuple[np.ndarray, np.ndarray, TruncatedSVD]:
    """返回归一化的 UΣ、V embedding 以及拟合后的 SVD 估计器。

    当矩阵秩小于 128 时先补零再归一化以满足 pgvector 存储形状；补零不代表学习到新信息，
    调用方不能把它解释成完整语义 embedding。
    """
    if embedding_dim != EMBEDDING_DIM:
        raise ValueError(
            f"SVD embedding_dim 必须为 {EMBEDDING_DIM}，以匹配 pgvector 契约"
        )
    n_components = max(2, min(embedding_dim, min(matrix.shape) - 1))
    svd = TruncatedSVD(
        n_components=n_components,
        n_iter=SVD_N_ITER,
        random_state=seed,
        algorithm="randomized",
    )
    user_emb = svd.fit_transform(matrix).astype(np.float32)
    note_emb = svd.components_.T.astype(np.float32)

    if user_emb.shape[1] < EMBEDDING_DIM:
        pad_user = np.zeros(
            (user_emb.shape[0], EMBEDDING_DIM - user_emb.shape[1]), dtype=np.float32
        )
        user_emb = np.concatenate([user_emb, pad_user], axis=1)
        pad_note = np.zeros(
            (note_emb.shape[0], EMBEDDING_DIM - note_emb.shape[1]), dtype=np.float32
        )
        note_emb = np.concatenate([note_emb, pad_note], axis=1)

    # L2 归一化后点积等价于余弦相似度，在线检索可直接使用向量内积排序。
    user_emb = user_emb / (np.linalg.norm(user_emb, axis=1, keepdims=True) + 1e-9)
    note_emb = note_emb / (np.linalg.norm(note_emb, axis=1, keepdims=True) + 1e-9)

    return user_emb, note_emb, svd


def encode_interactions(interactions: pd.DataFrame) -> EncodedInteractions:
    """构建用户和笔记的双向 id 映射，排序后再映射，保证跨 run 一致。"""
    data = validate_interactions(interactions, min_rows=1)
    user_values = sorted(data["user_id"].astype(str).unique())
    note_values = sorted(data["note_id"].astype(str).unique())
    user_to_index = {v: i for i, v in enumerate(user_values)}
    note_to_index = {v: i for i, v in enumerate(note_values)}
    index_to_user = {i: v for v, i in user_to_index.items()}
    index_to_note = {i: v for v, i in note_to_index.items()}
    return {
        "user_to_index": user_to_index,
        "note_to_index": note_to_index,
        "index_to_user": index_to_user,
        "index_to_note": index_to_note,
        "data": data,
    }


def evaluate_retrieval(
    user_emb: np.ndarray,
    note_emb: np.ndarray,
    interactions: pd.DataFrame,
    user_to_index: dict[str, int],
    note_to_index: dict[str, int],
    k: int = DEFAULT_EVAL_K,
) -> dict[str, float]:
    """让每条验证正例与全部已知物品比较并计算 top-k 命中。

    这是行级协议：只判断该行物品是否进入 top-k，不把同一用户的多个相关物品聚合为
    recall 分母，因此结果用于管线回归而非完整线上指标声明。
    """
    if len(interactions) == 0:
        return {
            "hit_rate_at_k": 0.0,
            "recall_at_k": 0.0,
            "validation_rows": 0.0,
            "k": float(k),
        }

    data = validate_interactions(interactions, min_rows=1)
    positives = select_positive_interactions(data)

    hits = 0
    total = 0
    for _, row in positives.iterrows():
        uid = str(row["user_id"])
        nid = str(row["note_id"])
        if uid not in user_to_index or nid not in note_to_index:
            continue
        total += 1
        u_vec = user_emb[user_to_index[uid]]
        scores = note_emb @ u_vec
        topk_idx = np.argsort(-scores)[:k]
        if note_to_index[nid] in topk_idx:
            hits += 1

    hit_rate = hits / max(1.0, float(total))
    # 每个评估行只有一个相关物品，因此本协议下 recall 与 hit rate 数值相同。
    recall = hit_rate
    return {
        "hit_rate_at_k": round(float(hit_rate), 8),
        "recall_at_k": round(float(recall), 8),
        "validation_rows": float(len(data)),
        "positive_validation_rows": float(len(positives)),
        "known_positive_validation_rows": float(total),
        "k": float(k),
    }


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="训练 SVD 召回基线模型")
    parser.add_argument("--interactions", type=Path, help="规范交互 CSV 路径")
    parser.add_argument("--manifest", type=Path, help="数据集 manifest 路径")
    parser.add_argument("--dataset-id", help="--interactions 的稳定数据集标识")
    parser.add_argument("--output-dir", type=Path, default=Path("models/svd"))
    parser.add_argument("--version", default="local-baseline")
    parser.add_argument("--min-rows", type=int, default=100)
    parser.add_argument("--embedding-dim", type=int, default=EMBEDDING_DIM)
    parser.add_argument("--eval-k", type=int, default=DEFAULT_EVAL_K)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--smoke-test", action="store_true", help="跑冒烟测试")
    return parser.parse_args(argv)


def load_data(args: argparse.Namespace) -> tuple[pd.DataFrame, str, bool]:
    """按参数加载数据。"""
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


def train_baseline_svd(
    interactions: pd.DataFrame,
    output_dir: Path | str,
    version: str,
    dataset_id: str,
    embedding_dim: int = EMBEDDING_DIM,
    eval_k: int = DEFAULT_EVAL_K,
    seed: int = DEFAULT_SEED,
    smoke_test: bool = False,
) -> Path:
    """训练 SVD 召回基线并导出 128D 双侧 embedding 制品。

    Args:
        interactions: 规范交互 DataFrame，至少 2 行。
        output_dir: 制品输出目录，不存在时创建。
        version: 模型版本号，写入 metadata。
        dataset_id: 数据集标识，写入 metadata。
        embedding_dim: 必须等于 EMBEDDING_DIM（pgvector 列契约）。
        eval_k: 离线评估的截断位置。
        seed: 随机种子（初始化与负采样）。
        smoke_test: True 时缩减迭代轮数用于冒烟验证。

    Returns:
        Path: metadata JSON 文件路径；同目录产出 user/note embeddings 与
        双向 id_mapping.json。

    Raises:
        ValueError: embedding_dim 非 128 或交互数据不满足规范校验。

    Note:
        副作用：向 output_dir 写入模型制品文件（覆盖同名文件）。
    """
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)

    if embedding_dim != EMBEDDING_DIM:
        raise ValueError(
            f"SVD embedding_dim 必须为 {EMBEDDING_DIM}，以匹配 pgvector 契约"
        )

    data = validate_interactions(interactions, min_rows=2)
    try:
        train_idx, val_idx = time_based_split(data, val_ratio=DEFAULT_VAL_RATIO)
    except ValueError:
        if not smoke_test:
            raise
        train_idx, val_idx = deterministic_split(
            len(data), val_ratio=DEFAULT_VAL_RATIO, seed=seed
        )
    train_data = data.iloc[train_idx].reset_index(drop=True)
    validation_data = data.iloc[val_idx].reset_index(drop=True)

    positive_train_data = select_positive_interactions(train_data)
    if len(positive_train_data) < 2:
        raise ValueError("SVD 训练至少需要 2 条明确正反馈，view 曝光不能作为正例")
    encoded = encode_interactions(positive_train_data)
    user_to_index = encoded["user_to_index"]
    note_to_index = encoded["note_to_index"]
    fitted_data = encoded["data"]

    matrix = build_interaction_matrix(fitted_data, user_to_index, note_to_index)
    user_emb, note_emb, svd = factorize_matrix(
        matrix, embedding_dim=embedding_dim, seed=seed
    )

    metrics = evaluate_retrieval(
        user_emb,
        note_emb,
        validation_data,
        user_to_index,
        note_to_index,
        k=eval_k,
    )
    metrics["explained_variance"] = round(float(svd.explained_variance_ratio_.sum()), 8)
    metrics["embedding_dim"] = float(EMBEDDING_DIM)

    user_emb_path = out / "user_embeddings.npy"
    note_emb_path = out / "note_embeddings.npy"
    np.save(user_emb_path, user_emb)
    np.save(note_emb_path, note_emb)

    id_mapping = {
        "user_id_to_idx": user_to_index,
        "note_id_to_idx": note_to_index,
        "user_idx_to_id": encoded["index_to_user"],
        "note_idx_to_id": encoded["index_to_note"],
        "embedding_dim": EMBEDDING_DIM,
    }
    id_mapping_path = out / "id_mapping.json"
    id_mapping_path.write_text(
        json.dumps(id_mapping, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    feature_schema_path = out / "feature_schema.json"
    feature_schema_path.write_text(
        json.dumps(
            {
                "embedding_dim": EMBEDDING_DIM,
                "user_embedding_file": user_emb_path.name,
                "note_embedding_file": note_emb_path.name,
                "id_mapping_file": id_mapping_path.name,
                "serving_endpoint": "/v1/predict/retrieval",
                "label_names": list(EVENT_LABELS),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    interactions_path = out / "training_interactions.csv"
    train_data.to_csv(interactions_path, index=False)

    build_baseline_artifacts(
        interactions=train_data,
        output_dir=out / "baseline_tables",
        dataset_id=dataset_id,
        version=version,
        synthetic=smoke_test,
    )

    metadata_path = write_metadata(
        MetadataArgs(
            output_dir=out,
            model_name="baseline_svd_retrieval",
            version=version,
            dataset_path=interactions_path,
            feature_names=[f"svd_factor_{i}" for i in range(EMBEDDING_DIM)],
            metrics=metrics,
            artifact_files=[
                user_emb_path.name,
                note_emb_path.name,
                id_mapping_path.name,
                feature_schema_path.name,
                interactions_path.name,
            ],
            artifacts={
                "user_embeddings": user_emb_path.name,
                "note_embeddings": note_emb_path.name,
                "id_mapping": id_mapping_path.name,
                "feature_schema": feature_schema_path.name,
            },
            dataset={"dataset_id": dataset_id},
            stats={
                "num_interactions": int(len(train_data)),
                "num_positive_interactions": int(len(fitted_data)),
                "validation_interactions": int(len(validation_data)),
                "num_users": len(user_to_index),
                "num_items": len(note_to_index),
                "embedding_dim": EMBEDDING_DIM,
            },
            quality={
                "synthetic": bool(smoke_test),
                "synthetic_smoke_only": bool(smoke_test),
                "warnings": ["这是 smoke 测试模型，只能测管线通不通"]
                if smoke_test
                else [],
            },
            config={
                "embedding_dim": embedding_dim,
                "eval_k": eval_k,
                "seed": seed,
                "algorithm": "truncated_svd_randomized",
            },
        )
    )
    return metadata_path


def main(argv: Sequence[str] | None = None) -> None:
    """命令行入口，串起来：parse → load → 训 → 导出。"""
    args = parse_args(argv)
    np.random.seed(args.seed)
    interactions, dataset_id, smoke_test = load_data(args)
    with tracked_run("svd_retrieval", args.version):
        metadata_path = train_baseline_svd(
            interactions=interactions,
            output_dir=args.output_dir,
            version=args.version,
            dataset_id=dataset_id,
            embedding_dim=args.embedding_dim,
            eval_k=args.eval_k,
            seed=args.seed,
            smoke_test=smoke_test,
        )
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        log_params(
            {
                "model_type": "truncated_svd",
                "dataset_id": dataset_id,
                "embedding_dim": args.embedding_dim,
                "eval_k": args.eval_k,
                "seed": args.seed,
                "synthetic_smoke_only": smoke_test,
            }
        )
        log_metrics(metadata.get("metrics", {}))
        log_model(
            model=None,
            model_name="recsys-svd-retrieval",
            model_dir=args.output_dir,
            metrics=metadata.get("metrics", {}),
            register=not smoke_test,
            synthetic_smoke_only=smoke_test,
            tags={"dataset_id": dataset_id, "embedding_dim": args.embedding_dim},
        )
    print(f"SVD 召回模型训练完成，元数据: {metadata_path}")


if __name__ == "__main__":
    main()
