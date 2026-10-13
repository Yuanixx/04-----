"""用 batch 内 softmax 训练双塔召回基线。

默认温度固定为 0.07，导出向量按 128D pgvector 契约做 L2 归一化。同一 batch 的其他物品
被当作负例；若多行共享相关物品会产生 false negative，本脚本不做修正。只有明确正反馈
会组成塔间正例，未点击曝光只参与训练期统计。Torch 可选导入，但训练、评估和导出
embedding 都需要它。
"""

from __future__ import annotations

import argparse
import json
import warnings
from pathlib import Path
from typing import Sequence, TypedDict

import numpy as np
import pandas as pd

# torch 可选导入
try:
    import torch
    import torch.nn as nn

    HAS_TORCH = True
except ImportError:
    torch = None
    nn = None
    HAS_TORCH = False
    warnings.warn("torch 没装，双塔训练功能不可用，只能跑数据准备逻辑")

from scripts.baseline_data import (
    DEFAULT_SEED,
    DEFAULT_VAL_RATIO,
    EMBEDDING_DIM,
    MetadataArgs,
    POSITIVE_EVENT_TYPES,
    build_baseline_artifacts,
    deterministic_split,
    load_or_create_interactions,
    select_positive_interactions,
    time_based_split,
    validate_interactions,
    write_metadata,
)
from scripts.dataset_import import import_dataset
from scripts.mlflow_tracker import (
    tracked_run,
    log_artifact,
    log_metrics,
    log_model,
    log_params,
)


# 基线常量会在适用时写入 artifact metadata，便于复现实验。
USER_FEAT_DIM = 32
NOTE_FEAT_DIM = 32
TEMPERATURE = 0.07  # in-batch softmax 温度系数，0.07 是对比学习常用值
TOWER_HIDDEN_DIM = 128
EVAL_BATCH_SIZE = 256
USER_FEAT_NORM = 1000.0  # 用户交互数归一化分母
USER_FEAT_UNIQUE_NOTE_NORM = 500.0
USER_FEAT_DWELL_NORM = 300.0
NOTE_FEAT_EXPOSURE_NORM = 10000.0  # 笔记曝光数归一化分母
NOTE_FEAT_UNIQUE_USER_NORM = 5000.0


class EncodedInteractions(TypedDict):
    """训练编码结果的键契约；``data`` 是校验后的交互 DataFrame。"""

    user_ids: np.ndarray
    note_ids: np.ndarray
    user_features: np.ndarray
    note_features: np.ndarray
    user_to_idx: dict[str, int]
    note_to_idx: dict[str, int]
    all_user_features: np.ndarray
    all_note_features: np.ndarray
    data: pd.DataFrame
    positive_pairs: pd.DataFrame


class EvaluationPairs(TypedDict):
    """验证正例编码结果；仅保留训练期已见用户/物品的行。"""

    user_ids: np.ndarray
    note_ids: np.ndarray
    user_features: np.ndarray
    known_rows: int
    total_positive_rows: int


if HAS_TORCH:

    class TwoTower(nn.Module):
        """对称的用户/笔记塔，输出向量具有单位 L2 范数。"""

        def __init__(
            self,
            num_users: int,
            num_notes: int,
            embedding_dim: int = EMBEDDING_DIM,
            user_feat_dim: int = USER_FEAT_DIM,
            note_feat_dim: int = NOTE_FEAT_DIM,
        ):
            """创建用户/笔记 embedding 与特征塔，输出维度为 128。

            Args:
                num_users: 用户词表大小。
                num_notes: 笔记词表大小。
                embedding_dim: 输出向量维度，须与 pgvector 契约一致（128）。
                user_feat_dim: 用户侧特征宽度。
                note_feat_dim: 笔记侧特征宽度。

            Note:
                双塔输出均为 L2 归一化向量；塔结构改动必须同步导出与
                serving 检索逻辑。
            """
            super().__init__()
            self.user_emb = nn.Embedding(num_users, embedding_dim)
            self.note_emb = nn.Embedding(num_notes, embedding_dim)

            self.user_tower = nn.Sequential(
                nn.Linear(embedding_dim + user_feat_dim, TOWER_HIDDEN_DIM),
                nn.ReLU(),
                nn.BatchNorm1d(TOWER_HIDDEN_DIM),
                nn.Linear(TOWER_HIDDEN_DIM, embedding_dim),
            )
            self.note_tower = nn.Sequential(
                nn.Linear(embedding_dim + note_feat_dim, TOWER_HIDDEN_DIM),
                nn.ReLU(),
                nn.BatchNorm1d(TOWER_HIDDEN_DIM),
                nn.Linear(TOWER_HIDDEN_DIM, embedding_dim),
            )

        def forward_user(
            self, user_ids: torch.Tensor, user_feats: torch.Tensor
        ) -> torch.Tensor:
            """用户塔前向，返回 L2 归一化后的用户 embedding。

            Args:
                user_ids: (B,) 词表索引。
                user_feats: (B, user_feat_dim) 侧特征。

            Returns:
                torch.Tensor: (B, embedding_dim) 单位向量；归一化是内积
                检索与余弦等价的前提，导出与在线必须保持一致。
            """
            emb = self.user_emb(user_ids)
            out = self.user_tower(torch.cat([emb, user_feats], dim=1))
            return nn.functional.normalize(out, p=2, dim=1)

        def forward_note(
            self, note_ids: torch.Tensor, note_feats: torch.Tensor
        ) -> torch.Tensor:
            """笔记塔前向，返回 L2 归一化后的笔记 embedding。

            Args:
                note_ids: (B,) 词表索引。
                note_feats: (B, note_feat_dim) 侧特征。

            Returns:
                torch.Tensor: (B, embedding_dim) 单位向量。
            """
            emb = self.note_emb(note_ids)
            out = self.note_tower(torch.cat([emb, note_feats], dim=1))
            return nn.functional.normalize(out, p=2, dim=1)

    def in_batch_softmax_loss(
        user_vecs: torch.Tensor,
        note_vecs: torch.Tensor,
        temperature: float = TEMPERATURE,
    ) -> torch.Tensor:
        """在 batch 相似度矩阵上计算交叉熵。

        对角线配对是正例，其余位置是负例；重复或相关物品不会被 mask，因此该损失只代表
        召回基线的近似目标。
        """
        logits = torch.mm(user_vecs, note_vecs.T) / temperature
        labels = torch.arange(len(user_vecs), dtype=torch.long, device=user_vecs.device)
        return nn.CrossEntropyLoss()(logits, labels)

    class InteractionDataset(torch.utils.data.Dataset):
        """交互数据集，返回用户 id、用户特征、笔记 id、笔记特征。"""

        def __init__(self, encoded: EncodedInteractions):
            """将编码后的 numpy/列表特征转换为 PyTorch 张量。"""
            self.user_ids = torch.tensor(encoded["user_ids"], dtype=torch.long)
            self.note_ids = torch.tensor(encoded["note_ids"], dtype=torch.long)
            self.user_feats = torch.tensor(
                encoded["user_features"], dtype=torch.float32
            )
            self.note_feats = torch.tensor(
                encoded["note_features"], dtype=torch.float32
            )

        def __len__(self) -> int:
            """返回交互样本数。"""
            return len(self.user_ids)

        def __getitem__(
            self, idx: int
        ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
            """按索引返回一条用户和笔记的 id/特征四元组。"""
            return (
                self.user_ids[idx],
                self.user_feats[idx],
                self.note_ids[idx],
                self.note_feats[idx],
            )


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="训练双塔召回模型")
    parser.add_argument("--interactions", type=Path, help="规范交互 CSV 路径")
    parser.add_argument("--manifest", type=Path, help="数据集 manifest 路径")
    parser.add_argument("--dataset-id", help="--interactions 的稳定数据集标识")
    parser.add_argument("--output-dir", type=Path, default=Path("models/two_tower"))
    parser.add_argument("--version", default="local-baseline")
    parser.add_argument("--min-rows", type=int, default=100)
    parser.add_argument("--embedding-dim", type=int, default=EMBEDDING_DIM)
    parser.add_argument("--batch-size", type=int, default=128)
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1e-3)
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
        return (
            load_or_create_interactions(
                import_result.interactions_path, min_rows=args.min_rows
            ),
            dataset_id,
            False,
        )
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


def encode_interactions(
    interactions: pd.DataFrame,
    positive_pairs: pd.DataFrame | None = None,
) -> EncodedInteractions:
    """用训练段统计构造特征，并把其中的正反馈编码成模型训练配对。

    Args:
        interactions: 规范交互 DataFrame，提供特征统计与词表来源。
        positive_pairs: 可选的显式正例对；None 时从交互中按共享召回
            正例语义（排除 view）自动选取。

    Returns:
        EncodedInteractions: 含双侧 ID 映射、特征矩阵、正例对索引与
            原始数据的编码结果字典。

    Raises:
        ValueError: 明确正反馈不足 2 条——view 曝光不能作为双塔正例。

    Note:
        词表按排序后顺序构建，保证跨 run 一致；未出现在正例中的笔记
        不进入 note 词表（防止未点击曝光成为对角线正例）。
    """
    data = validate_interactions(interactions, min_rows=1)
    pairs = select_positive_interactions(
        data if positive_pairs is None else positive_pairs
    )
    if len(pairs) < 2:
        raise ValueError("双塔训练至少需要 2 条明确正反馈，view 曝光不能作为正例")

    user_values = sorted(pairs["user_id"].astype(str).unique())
    note_values = sorted(pairs["note_id"].astype(str).unique())
    user_to_idx = {v: i for i, v in enumerate(user_values)}
    note_to_idx = {v: i for i, v in enumerate(note_values)}

    # 用户前四维是计数/比率；该基线的 4..31 维保持零值，不携带学习到的来源信号。
    user_feats = np.zeros((len(user_to_idx), USER_FEAT_DIM), dtype=np.float32)
    for uid, idx in user_to_idx.items():
        group = data[data["user_id"].astype(str) == uid]
        event_type = group["event_type"]
        user_feats[idx, 0] = len(group) / USER_FEAT_NORM
        user_feats[idx, 1] = group["note_id"].nunique() / USER_FEAT_UNIQUE_NOTE_NORM
        positives = event_type.isin(list(POSITIVE_EVENT_TYPES)).sum()
        user_feats[idx, 2] = positives / max(len(group), 1)
        user_feats[idx, 3] = (
            float(group["dwell_time"].mean()) / USER_FEAT_DWELL_NORM
            if len(group)
            else 0.0
        )

    # 笔记前四维是计数/比率；4..31 维保持零值，仅用于固定输入宽度。
    note_feats = np.zeros((len(note_to_idx), NOTE_FEAT_DIM), dtype=np.float32)
    for nid, idx in note_to_idx.items():
        group = data[data["note_id"].astype(str) == nid]
        event_type = group["event_type"]
        note_feats[idx, 0] = len(group) / NOTE_FEAT_EXPOSURE_NORM
        note_feats[idx, 1] = group["user_id"].nunique() / NOTE_FEAT_UNIQUE_USER_NORM
        positives = event_type.isin(list(POSITIVE_EVENT_TYPES)).sum()
        note_feats[idx, 2] = positives / max(len(group), 1)
        note_feats[idx, 3] = (
            float(group["dwell_time"].mean()) / USER_FEAT_DWELL_NORM
            if len(group)
            else 0.0
        )

    user_ids = pairs["user_id"].astype(str).map(user_to_idx).to_numpy(dtype=np.int64)
    note_ids = pairs["note_id"].astype(str).map(note_to_idx).to_numpy(dtype=np.int64)

    return {
        "user_ids": user_ids,
        "note_ids": note_ids,
        "user_features": user_feats[user_ids],
        "note_features": note_feats[note_ids],
        "user_to_idx": user_to_idx,
        "note_to_idx": note_to_idx,
        "all_user_features": user_feats,
        "all_note_features": note_feats,
        "data": data,
        "positive_pairs": pairs,
    }


def encode_evaluation_pairs(
    interactions: pd.DataFrame, encoded: EncodedInteractions
) -> EvaluationPairs:
    """按训练期映射编码验证正例；冷启动用户或物品不伪装成可评估样本。

    Args:
        interactions: 验证段交互 DataFrame。
        encoded: 训练期 :func:`encode_interactions` 的输出，提供词表与特征。

    Returns:
        EvaluationPairs: 含可评估对索引、对应特征矩阵、已知行数与总正例行数；
        ``known_rows < total_positive_rows`` 的差值即冷启动丢弃量，
        评估指标必须结合该比例解读。
    """
    positives = select_positive_interactions(interactions)
    user_ids = positives["user_id"].astype(str).map(encoded["user_to_idx"])
    note_ids = positives["note_id"].astype(str).map(encoded["note_to_idx"])
    known = user_ids.notna() & note_ids.notna()
    user_array = user_ids.loc[known].to_numpy(dtype=np.int64)
    note_array = note_ids.loc[known].to_numpy(dtype=np.int64)
    return {
        "user_ids": user_array,
        "note_ids": note_array,
        "user_features": encoded["all_user_features"][user_array],
        "known_rows": int(known.sum()),
        "total_positive_rows": int(len(positives)),
    }


if HAS_TORCH:

    def _train_one_epoch(
        model: TwoTower,
        loader: torch.utils.data.DataLoader,
        optimizer: torch.optim.Optimizer,
        device: torch.device,
    ) -> float:
        """执行一个训练 epoch 的 batch 内 softmax 对比学习。

        Args:
            model: 双塔模型。
            loader: 产出 (user_ids, user_feats, note_ids, note_feats) 的加载器。
            optimizer: 参数更新器。
            device: 训练设备。

        Returns:
            float: 本 epoch 平均 loss；无 batch 时返回 0.0。

        Note:
            副作用：更新模型参数；梯度清零/反传都在本函数内完成。
        """
        model.train()
        total_loss = 0.0
        batches = 0
        for user_ids, user_feats, note_ids, note_feats in loader:
            user_ids = user_ids.to(device)
            user_feats = user_feats.to(device)
            note_ids = note_ids.to(device)
            note_feats = note_feats.to(device)

            optimizer.zero_grad()
            user_vecs = model.forward_user(user_ids, user_feats)
            note_vecs = model.forward_note(note_ids, note_feats)
            loss = in_batch_softmax_loss(user_vecs, note_vecs)
            loss.backward()
            optimizer.step()

            total_loss += loss.item()
            batches += 1
        return total_loss / max(batches, 1)

    def _hitrate_at_k(
        model: TwoTower,
        encoded: EncodedInteractions,
        evaluation: EvaluationPairs,
        device: torch.device,
        k: int = 10,
    ) -> float:
        """分批把验证行与全部已编码物品比较，计算行级 HitRate@k。

        每行只有一个目标 note_id；指标不聚合同一用户的多相关物品，也不排除训练期已见物品。
        """
        model.eval()
        hits = 0
        total = 0
        with torch.no_grad():
            all_note_ids = torch.arange(
                len(encoded["note_to_idx"]), dtype=torch.long, device=device
            )
            all_note_feats = torch.tensor(
                encoded["all_note_features"], dtype=torch.float32, device=device
            )
            all_note_vecs = model.forward_note(all_note_ids, all_note_feats)

            for i in range(0, len(evaluation["user_ids"]), EVAL_BATCH_SIZE):
                user_ids = torch.tensor(
                    evaluation["user_ids"][i : i + EVAL_BATCH_SIZE],
                    dtype=torch.long,
                    device=device,
                )
                user_feats = torch.tensor(
                    evaluation["user_features"][i : i + EVAL_BATCH_SIZE],
                    dtype=torch.float32,
                    device=device,
                )
                user_vecs = model.forward_user(user_ids, user_feats)

                scores = torch.mm(user_vecs, all_note_vecs.T)
                topk = (
                    torch.topk(scores, k=min(k, scores.shape[1]), dim=1)
                    .indices.cpu()
                    .numpy()
                )
                true_note_ids = evaluation["note_ids"][i : i + EVAL_BATCH_SIZE]
                for j in range(len(true_note_ids)):
                    if true_note_ids[j] in topk[j]:
                        hits += 1
                    total += 1
        return hits / max(total, 1)

    def _export_embeddings(
        model: TwoTower,
        encoded: EncodedInteractions,
        output_dir: Path,
        device: torch.device,
    ) -> tuple[Path, Path]:
        """导出全量用户和笔记 embedding 为 npy 文件，给召回服务用。

        Args:
            model: 训练完成的双塔模型。
            encoded: 编码结果，提供全量词表与特征。
            output_dir: 输出目录，必须已存在。
            device: 推理设备。

        Returns:
            tuple[Path, Path]: (user_embeddings.npy 路径, note_embeddings.npy
            路径)；行序与词表索引一致，供 pgvector 按索引写入。

        Note:
            副作用：向 output_dir 写入两个 npy 文件（覆盖同名文件）；
            推理在 no_grad 下分批执行以控制显存峰值。
        """
        model.eval()
        with torch.no_grad():
            all_user_ids = torch.arange(
                len(encoded["user_to_idx"]), dtype=torch.long, device=device
            )
            all_user_feats = torch.tensor(
                encoded["all_user_features"], dtype=torch.float32, device=device
            )
            user_emb = model.forward_user(all_user_ids, all_user_feats).cpu().numpy()

            all_note_ids = torch.arange(
                len(encoded["note_to_idx"]), dtype=torch.long, device=device
            )
            all_note_feats = torch.tensor(
                encoded["all_note_features"], dtype=torch.float32, device=device
            )
            note_emb = model.forward_note(all_note_ids, all_note_feats).cpu().numpy()

        user_emb_path = output_dir / "user_embeddings.npy"
        note_emb_path = output_dir / "note_embeddings.npy"
        np.save(user_emb_path, user_emb)
        np.save(note_emb_path, note_emb)
        return user_emb_path, note_emb_path


def main(argv: Sequence[str] | None = None) -> None:
    """训练主入口：parse_args → load_data → 编码 → 构建 loader → 训练 → 评估 → 导出。"""
    args = parse_args(argv)

    if not HAS_TORCH:
        print("错误：torch 没装，没法训练双塔模型，请先 pip install torch")
        return

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    if args.embedding_dim != EMBEDDING_DIM:
        raise ValueError(
            f"双塔 embedding_dim 必须为 {EMBEDDING_DIM}，以匹配 pgvector 契约"
        )
    if args.batch_size < 2:
        raise ValueError(
            "双塔 batch_size 至少为 2，BatchNorm 和 batch 内负例都需要多个样本"
        )
    args.output_dir.mkdir(parents=True, exist_ok=True)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    interactions, dataset_id, smoke_test = load_data(args)
    data = validate_interactions(interactions, min_rows=args.min_rows)
    try:
        train_idx, val_idx = time_based_split(data, val_ratio=DEFAULT_VAL_RATIO)
    except ValueError:
        if not smoke_test:
            raise
        train_idx, val_idx = deterministic_split(
            len(data), val_ratio=DEFAULT_VAL_RATIO, seed=args.seed
        )

    train_data = data.iloc[train_idx].reset_index(drop=True)
    validation_data = data.iloc[val_idx].reset_index(drop=True)
    encoded = encode_interactions(train_data)
    evaluation = encode_evaluation_pairs(validation_data, encoded)

    dataset = InteractionDataset(encoded)
    effective_batch_size = min(args.batch_size, len(dataset))
    drop_last = len(dataset) % effective_batch_size == 1
    generator = torch.Generator().manual_seed(args.seed)
    train_loader = torch.utils.data.DataLoader(
        dataset,
        batch_size=effective_batch_size,
        shuffle=True,
        generator=generator,
        drop_last=drop_last,
    )

    model = TwoTower(
        num_users=max(1, len(encoded["user_to_idx"])),
        num_notes=max(1, len(encoded["note_to_idx"])),
        embedding_dim=args.embedding_dim,
    ).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr)

    mlflow_run = tracked_run("two_tower_retrieval", args.version)

    print(
        f"在 {device} 上训练双塔模型，用户数 {len(encoded['user_to_idx'])}，"
        f"笔记数 {len(encoded['note_to_idx'])}，数据量 {len(dataset)}"
    )

    with mlflow_run:
        log_params(
            {
                "num_users": len(encoded["user_to_idx"]),
                "num_notes": len(encoded["note_to_idx"]),
                "embedding_dim": args.embedding_dim,
                "batch_size": args.batch_size,
                "temperature": TEMPERATURE,
                "dataset_id": dataset_id,
                "synthetic_smoke_only": smoke_test,
            }
        )

        last_loss = 0.0
        for epoch in range(args.epochs):
            last_loss = _train_one_epoch(model, train_loader, optimizer, device)
            print(f"Epoch {epoch + 1}/{args.epochs} - 损失: {last_loss:.4f}")
            log_metrics({"train_loss": last_loss}, step=epoch)

        hit_rate = _hitrate_at_k(model, encoded, evaluation, device, k=10)
        metrics = {
            "train_loss": float(last_loss),
            "hit_rate_at_10": float(hit_rate),
            "validation_rows": float(len(validation_data)),
            "validation_positive_rows": float(evaluation["total_positive_rows"]),
            "validation_known_positive_rows": float(evaluation["known_rows"]),
        }

        user_emb_path, note_emb_path = _export_embeddings(
            model, encoded, args.output_dir, device
        )

        id_mapping = {
            "user_id_to_idx": encoded["user_to_idx"],
            "note_id_to_idx": encoded["note_to_idx"],
            "embedding_dim": args.embedding_dim,
        }
        id_mapping_path = args.output_dir / "id_mapping.json"
        id_mapping_path.write_text(
            json.dumps(id_mapping, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        model_path = args.output_dir / "two_tower_model.pth"
        torch.save(model.state_dict(), model_path)

        interactions_path = args.output_dir / "training_interactions.csv"
        train_data.to_csv(interactions_path, index=False)

        build_baseline_artifacts(
            interactions=train_data,
            output_dir=args.output_dir / "baseline_tables",
            dataset_id=dataset_id,
            version=args.version,
            synthetic=smoke_test,
        )

        metadata_path = write_metadata(
            MetadataArgs(
                output_dir=args.output_dir,
                model_name="baseline_two_tower_retrieval",
                version=args.version,
                dataset_path=interactions_path,
                feature_names=(
                    [f"user_feat_{i}" for i in range(USER_FEAT_DIM)]
                    + [f"note_feat_{i}" for i in range(NOTE_FEAT_DIM)]
                ),
                metrics=metrics,
                artifact_files=[
                    model_path.name,
                    user_emb_path.name,
                    note_emb_path.name,
                    id_mapping_path.name,
                    interactions_path.name,
                ],
                artifacts={
                    "model_state_dict": model_path.name,
                    "user_embeddings": user_emb_path.name,
                    "note_embeddings": note_emb_path.name,
                    "id_mapping": id_mapping_path.name,
                },
                dataset={"dataset_id": dataset_id},
                stats={
                    "num_interactions": int(len(train_data)),
                    "num_positive_pairs": int(len(dataset)),
                    "num_users": len(encoded["user_to_idx"]),
                    "num_items": len(encoded["note_to_idx"]),
                    "embedding_dim": args.embedding_dim,
                    "temperature": TEMPERATURE,
                },
                quality={
                    "synthetic": bool(smoke_test),
                    "synthetic_smoke_only": bool(smoke_test),
                    "warnings": ["这是 smoke 测试模型，只能测管线通不通"]
                    if smoke_test
                    else [],
                },
                config={
                    "seed": args.seed,
                    "epochs": args.epochs,
                    "batch_size": args.batch_size,
                    "lr": args.lr,
                    "embedding_dim": args.embedding_dim,
                    "temperature": TEMPERATURE,
                },
            )
        )

        for f in [
            model_path,
            user_emb_path,
            note_emb_path,
            id_mapping_path,
            metadata_path,
        ]:
            if Path(f).exists():
                log_artifact(f, "bundle")
        log_model(
            model=model,
            model_name="recsys-two-tower",
            model_dir=args.output_dir,
            metrics=metrics,
            register=not smoke_test,
            synthetic_smoke_only=smoke_test,
            tags={"dataset_id": dataset_id, "embedding_dim": args.embedding_dim},
        )

        print(f"模型保存到 {model_path}")
        print(f"元数据写到 {metadata_path}")


if __name__ == "__main__":
    main()
