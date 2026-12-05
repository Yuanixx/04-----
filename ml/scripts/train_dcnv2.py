"""训练并导出 canonical 六目标 DCN-V2 精排模型。

输入契约是 ``fine-v2``：按 ``FINE_FEATURE_NAMES`` 排列的 500 个 float32；输出按
ctr/like/collect/dwell/comment/share 固定顺序给出概率。完整的曝光级 ``label_*`` 列保留多热
监督，缺少完整列的旧数据才按 ``event_type``/``dwell_time`` 回退映射。

真实数据使用 80/20 时间切分；只有 ``--smoke-test`` 允许在时间轴异常时使用确定性非时间切分，
并把产物标记为 ``synthetic_smoke_only``。导入阶段可没有 Torch，但张量准备、训练和 ONNX
导出都要求 Torch。
"""

import argparse
import json
import time
import warnings
from pathlib import Path
from typing import Sequence

import numpy as np
import pandas as pd

# 保持数据/CLI 模块在未安装 Torch 的环境中仍可导入；真正训练时再明确报错。
try:
    import torch
    import torch.nn as nn
    from sklearn.metrics import roc_auc_score

    HAS_TORCH = True
except ImportError:
    torch = None
    nn = None
    roc_auc_score = None
    HAS_TORCH = False
    warnings.warn("torch 没装，DCN-V2 训练功能不可用，只能跑数据准备相关逻辑")

from scripts.baseline_data import (
    DEFAULT_SEED,
    DEFAULT_VAL_RATIO,
    EMBEDDING_DIM,
    EVENT_LABELS,
    FINE_CONTRACT_VERSION,
    FINE_DIM,
    FINE_FEATURE_NAMES,
    DWELL_POSITIVE_SECONDS,
    MetadataArgs,
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    build_fine_feature_frame,
    deterministic_split,
    load_or_create_interactions,
    time_based_split,
    validate_interactions,
    write_metadata,
)
from scripts.dataset_import import import_dataset
from scripts.exposure_bias import estimate_propensity, ips_weights
from scripts.ranking_metrics import slate_metrics
from scripts.mlflow_tracker import (
    tracked_run,
    log_artifact,
    log_metrics,
    log_model,
    log_params,
)


# 架构和优化器默认值会写入 artifact metadata，便于复现与审计。
DCNV2_CROSS_LAYERS = 3
DCNV2_DEEP_LAYERS = [256, 128, 64]
DCNV2_DROPOUT_DEEP = 0.2
DCNV2_DROPOUT_TOWER = 0.1
DCNV2_TOWER_HIDDEN = 32
DCNV2_ONNX_OPSET = 18
# 正样本权重按 EVENT_LABELS 顺序排列；负样本权重保持 1。
DCNV2_TASK_WEIGHTS = [1.0, 2.0, 10.0, 1.0, 5.0, 20.0]
DCNV2_POSITIVE_EPS = 1e-7


if HAS_TORCH:

    class DCNV2(nn.Module):
        """全秩交叉网络、共享深层分支与六个任务塔组成的多任务精排模型。"""

        def __init__(
            self,
            num_features: int = FINE_DIM,
            embedding_dim: int = EMBEDDING_DIM,
            cross_layers: int = DCNV2_CROSS_LAYERS,
            deep_layers: list[int] | None = None,
            num_tasks: int = len(EVENT_LABELS),
        ):
            """初始化交叉网络、共享深层网络及六个任务塔。

            Args:
                num_features: 输入特征维度，默认 FINE_DIM=500。
                embedding_dim: 兼容参数，当前全秩结构未使用低秩嵌入。
                cross_layers: 交叉网络层数。
                deep_layers: 深层分支各层宽度；None 使用契约默认。
                num_tasks: 任务塔数量，默认六目标。

            Note:
                结构参数一经训练即被 ONNX 固化，修改必须同步
                feature-contracts 与 serving 校验。
            """
            super().__init__()
            deep_layers = deep_layers or list(DCNV2_DEEP_LAYERS)
            self.cross_layers = nn.ModuleList(
                [nn.Linear(num_features, num_features) for _ in range(cross_layers)]
            )

            deep_input_dim = num_features
            deep: list[nn.Module] = []
            for dim in deep_layers:
                deep.extend(
                    [
                        nn.Linear(deep_input_dim, dim),
                        nn.ReLU(),
                        nn.BatchNorm1d(dim),
                        nn.Dropout(DCNV2_DROPOUT_DEEP),
                    ]
                )
                deep_input_dim = dim
            self.deep_net = nn.Sequential(*deep)

            fusion_dim = num_features + deep_layers[-1]
            self.task_towers = nn.ModuleList(
                [
                    nn.Sequential(
                        nn.Linear(fusion_dim, DCNV2_TOWER_HIDDEN),
                        nn.ReLU(),
                        nn.Dropout(DCNV2_DROPOUT_TOWER),
                        nn.Linear(DCNV2_TOWER_HIDDEN, 1),
                        nn.Sigmoid(),
                    )
                    for _ in range(num_tasks)
                ]
            )

        def forward(self, x):
            """逐层应用 ``x_(l+1)=x0*(W_l*x_l+b_l)+x_l`` 并返回六目标概率矩阵。"""
            x0 = x
            cross_out = x
            for layer in self.cross_layers:
                # ``*`` 表示逐元素相乘；x0 始终保持不变。
                cross_out = x0 * layer(cross_out) + cross_out

            deep_out = self.deep_net(x)
            combined = torch.cat([cross_out, deep_out], dim=1)
            outputs = [tower(combined).squeeze(-1) for tower in self.task_towers]
            return torch.stack(outputs, dim=1)

    class WeightedBCELoss(nn.Module):
        """按任务设置正样本权重，再对六个任务的 BCE 求均值。"""

        def __init__(self, task_weights: list[float]):
            """保存各目标正样本权重；负样本权重固定为 1。

            Args:
                task_weights: 六目标正样本权重，顺序与 EVENT_LABELS 一致。

            Note:
                权重只作用于正样本（缓解类别不平衡），负样本恒为 1，
                保证损失量纲与 AUC 评估解耦。
            """
            super().__init__()
            self.task_weights = task_weights

        def forward(self, pred, target, sample_weight=None):
            """计算六目标加权二元交叉熵并返回任务均值。

            ``pred`` 与 ``target`` 均为 ``[batch, 6]``；仅正样本项使用任务权重，概率先按
            ``DCNV2_POSITIVE_EPS`` 裁剪，避免 ``log(0)`` 产生非有限梯度。

            ``sample_weight`` 为 ``[batch]`` 的逐曝光权重（IPS 纠偏）：每个任务的
            损失按该任务权重和归一到加权均值，保证学习率不随权重尺度漂移。
            """
            loss = 0.0
            eps = DCNV2_POSITIVE_EPS
            for i, w in enumerate(self.task_weights):
                p = pred[:, i].clamp(eps, 1 - eps)
                t = target[:, i]
                # 只给正样本项乘任务权重，负样本项保持原始 BCE 权重。
                bce = -(w * t * torch.log(p) + (1 - t) * torch.log(1 - p))
                if sample_weight is None:
                    loss += bce.mean()
                else:
                    weights = sample_weight.to(bce.device, dtype=bce.dtype)
                    loss += (bce * weights).sum() / weights.sum().clamp_min(1e-8)
            return loss / len(self.task_weights)

    class DCNV2OnnxWrapper(nn.Module):
        """把每个 EVENT_LABELS 目标暴露为一个独立的 ONNX 输出张量。"""

        def __init__(self, model):
            """包装模型，将二维六目标张量拆成 ONNX 多输出。

            Args:
                model: 内部 DCNV2 模型，forward 返回 (N, 6) 张量。

            Note:
                serving 侧契约要求六个 (N,) 输出而非一个矩阵，
                本包装是导出图与契约之间的适配层。
            """
            super().__init__()
            self.model = model

        def forward(self, x):
            """把模型的 ``[batch, 6]`` 得分拆成六个 ``[batch]`` ONNX 输出。

            输出位置严格跟随 ``EVENT_LABELS``，Serving 依赖该顺序解释 ctr/like/collect/
            dwell/comment/share，不能按运行时分数重新排序。
            """
            scores = self.model(x)
            return tuple(scores[:, i] for i in range(scores.shape[1]))

    def train_epoch(model, loader, optimizer, criterion, device):
        """执行一个优化器 epoch，返回未加权的平均 batch loss。

        loader 提供 ``[batch, 500]`` 特征、六目标标签，可选第三项为逐样本权重
        （IPS 纠偏）；函数只更新传入模型/优化器，不写模型文件。
        """
        model.train()
        total_loss = 0.0
        for batch in loader:
            if len(batch) == 3:
                features, labels, sample_weight = batch
                sample_weight = sample_weight.to(device)
            else:
                features, labels = batch
                sample_weight = None
            features, labels = features.to(device), labels.to(device)
            optimizer.zero_grad()
            preds = model(features)
            loss = criterion(preds, labels, sample_weight=sample_weight)
            loss.backward()
            optimizer.step()
            total_loss += loss.item()
        return total_loss / max(len(loader), 1)

    def evaluate(model, loader, device):
        """计算每个任务的 ROC AUC。

        Args:
            model: 已加载权重的 DCN-V2 模型。
            loader: 批量数据加载器（可含逐样本权重，评估时忽略）。
            device: 推理设备（cpu/cuda）。

        Returns:
            list[float]: 六目标 AUC 列表；标签只有单一类别时以 0.5 作为
            不可判别哨兵值，避免 sklearn 抛错中断训练。
        """
        model.eval()
        all_preds = []
        all_labels = []
        with torch.no_grad():
            for batch in loader:
                features, labels = batch[0], batch[1]
                features = features.to(device)
                preds = model(features).cpu().numpy()
                all_preds.append(preds)
                all_labels.append(labels.numpy())

        all_preds = np.concatenate(all_preds, axis=0)
        all_labels = np.concatenate(all_labels, axis=0)

        metrics = {}
        for i, name in enumerate(EVENT_LABELS):
            try:
                auc = float(roc_auc_score(all_labels[:, i], all_preds[:, i]))
                metrics[f"auc_{name}"] = auc if np.isfinite(auc) else 0.5
            except ValueError:
                metrics[f"auc_{name}"] = 0.5
        metrics["auc_mean"] = float(np.mean(list(metrics.values())))
        return metrics

    def evaluate_slates(
        model,
        x,
        interactions: pd.DataFrame,
        val_idx: np.ndarray,
        device,
        batch_size: int = 512,
        k: int = 10,
    ) -> dict[str, float]:
        """在验证段曝光上按请求计算列表级指标（用 CTR 头打分）。

        为什么精排也要看 NDCG：AUC 只保证「点击样本分数高于非点击」，不保证一次
        请求里的前几条是对的。这里复用与召回相同的 ``slate_metrics``，请求键优先
        用 ``request_id``，缺失时才退回 (user_id, timestamp)。
        """
        model.eval()
        scores = np.zeros(len(val_idx), dtype=np.float64)
        with torch.no_grad():
            for start in range(0, len(val_idx), batch_size):
                chunk = val_idx[start : start + batch_size]
                feats = x[chunk].to(device)
                preds = model(feats).cpu().numpy()
                scores[start : start + len(chunk)] = preds[:, 0]

        frame = interactions.iloc[val_idx].reset_index(drop=True).copy()
        frame["score"] = scores
        if "label_ctr" not in frame.columns:
            frame["label_ctr"] = (
                frame["event_type"].astype(str).eq("click").astype(np.float64)
            )
        if not bool((frame["label_ctr"].to_numpy(dtype=np.float64) > 0).any()):
            return {
                "evaluated": 0.0,
                "ndcg@10": 0.0,
                "recall@10": 0.0,
                "coverage@10": 0.0,
            }
        group_columns = (
            ("request_id",) if "request_id" in frame.columns else ("user_id", "timestamp")
        )
        metrics = slate_metrics(
            frame,
            score_column="score",
            label_column="label_ctr",
            group_columns=group_columns,
            k_values=(k,),
        )
        metrics["evaluated"] = 1.0
        return {key: float(value) for key, value in metrics.items()}


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="训练 DCN-V2 精排多任务模型")
    parser.add_argument("--interactions", type=Path, help="规范交互 CSV 路径")
    parser.add_argument("--manifest", type=Path, help="数据集 manifest 路径")
    parser.add_argument("--dataset-id", help="--interactions 的稳定数据集标识")
    parser.add_argument("--output-dir", type=Path, default=Path("models/dcnv2"))
    parser.add_argument("--version", default="local-baseline")
    parser.add_argument("--min-rows", type=int, default=100)
    parser.add_argument("--batch-size", type=int, default=256)
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument(
        "--debias",
        choices=("none", "ips"),
        default="none",
        help="ips 表示按位置检视概率的倒数给曝光加权，减轻位置偏差",
    )
    parser.add_argument("--smoke-test", action="store_true", help="跑冒烟测试")
    return parser.parse_args(argv)


def load_data(args: argparse.Namespace) -> tuple[pd.DataFrame, str, bool]:
    """按参数加载数据，逻辑和其他训练脚本保持一致。"""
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


def prepare_tensors(
    interactions: pd.DataFrame,
    feature_stats_source: pd.DataFrame | None = None,
) -> tuple:
    """按 fine-v2 特征/标签契约构造 float32 张量。

    六个可选 label 列全部存在时优先保留一条曝光的多动作标签；只存在部分列则整帧回退到
    event_type 派生映射，避免把两种语义混在同一训练批次。返回值还包含特征名和规范化数据。
    """
    if not HAS_TORCH:
        raise RuntimeError("torch 没装，没法准备 DCN-V2 张量")
    data = validate_interactions(interactions, min_rows=1)
    fine_feats = build_fine_feature_frame(data, stats_source=feature_stats_source)
    x = torch.tensor(
        fine_feats[FINE_FEATURE_NAMES].to_numpy(dtype=np.float32), dtype=torch.float32
    )

    if all(column in data.columns for column in OPTIONAL_INTERACTION_LABEL_COLUMNS):
        labels = data.loc[:, OPTIONAL_INTERACTION_LABEL_COLUMNS].copy()
        labels.columns = list(EVENT_LABELS)
        labels = labels.astype(np.float32)
    else:
        event_type = data["event_type"]
        labels = pd.DataFrame(
            {
                "ctr": (event_type == "click").astype(np.float32),
                "like": (event_type == "like").astype(np.float32),
                "collect": (event_type == "collect").astype(np.float32),
                "dwell": (
                    (event_type == "dwell")
                    | (data["dwell_time"] >= DWELL_POSITIVE_SECONDS)
                ).astype(np.float32),
                "comment": (event_type == "comment").astype(np.float32),
                "share": (event_type == "share").astype(np.float32),
            },
            columns=list(EVENT_LABELS),
        )
    y = torch.tensor(labels.to_numpy(dtype=np.float32), dtype=torch.float32)
    return x, y, list(FINE_FEATURE_NAMES), data


def build_dataloaders(
    x,
    y,
    interactions: pd.DataFrame,
    batch_size: int,
    seed: int,
    allow_deterministic_fallback: bool = False,
    weights=None,
):
    """构造训练/验证 DataLoader，并返回写入 metadata 的精确切分策略。

    默认只接受时间切分；只有调用方明确允许且时间切分抛错时才使用 deterministic smoke
    回退。训练 loader 使用 seeded generator，保证同一输入和 seed 的 shuffle 可复现。
    传入 ``weights`` 时 DataLoader 额外产出逐样本权重，训练期用于 IPS 纠偏。
    """
    split_strategy = "time_based_80_20"
    try:
        train_idx, val_idx = time_based_split(interactions, val_ratio=DEFAULT_VAL_RATIO)
    except ValueError:
        # time_based_split 仅因时间轴不满足切分前提抛 ValueError；
        # 允许确定性回退时降级为 smoke 切分，否则原样传播。
        if not allow_deterministic_fallback:
            raise
        train_idx, val_idx = deterministic_split(
            len(x), val_ratio=DEFAULT_VAL_RATIO, seed=seed
        )
        split_strategy = "deterministic_smoke"

    if weights is None:
        dataset = torch.utils.data.TensorDataset(x, y)
    else:
        if len(weights) != len(x):
            raise ValueError(
                f"样本权重长度 {len(weights)} 与特征行数 {len(x)} 不一致"
            )
        dataset = torch.utils.data.TensorDataset(x, y, weights)
    generator = torch.Generator().manual_seed(seed)
    train_loader = torch.utils.data.DataLoader(
        torch.utils.data.Subset(dataset, train_idx.tolist()),
        batch_size=batch_size,
        shuffle=True,
        generator=generator,
    )
    val_loader = torch.utils.data.DataLoader(
        torch.utils.data.Subset(dataset, val_idx.tolist()),
        batch_size=batch_size,
        shuffle=False,
    )
    return train_loader, val_loader, train_idx, val_idx, split_strategy


def export_model(
    model,
    x,
    feature_names,
    interactions,
    output_dir: Path,
    device,
    args: argparse.Namespace,
    last_metrics: dict,
    dataset_id: str,
    smoke_test: bool,
    split_stats: dict,
    label_stats: dict,
) -> tuple[Path, Path]:
    """导出支持动态 batch 的自包含 ONNX 模型及 Serving 契约文件。

    同时写出 500D schema、训练交互快照和 metadata；smoke 工件会明确标记为不可晋级。函数
    不上传 registry，MLflow 记录由调用方的上下文负责。
    """
    model.eval()
    # Torch 2.7 即使声明 dynamic_shapes 也可能按 batch=1 特化，因此用两条样本导出。
    example_input = x[:2].to(device)
    onnx_path = output_dir / "dcnv2_model.onnx"
    export_wrapper = DCNV2OnnxWrapper(model).eval()
    torch.onnx.export(
        export_wrapper,
        example_input,
        onnx_path,
        input_names=["features"],
        output_names=list(EVENT_LABELS),
        dynamic_shapes={
            "x": {0: torch.export.Dim("batch_size", min=1, max=8192)},
        },
        opset_version=DCNV2_ONNX_OPSET,
        dynamo=True,
        external_data=False,
    )
    if not onnx_path.is_file() or onnx_path.stat().st_size == 0:
        raise RuntimeError(f"DCN-V2 ONNX 导出未生成有效文件: {onnx_path}")

    # 特征构造器已经输出声明的 0..1 范围；Serving 只校验 schema，不再执行学习到的归一化。
    feature_schema_path = output_dir / "feature_schema.json"
    feature_schema_path.write_text(
        json.dumps(
            {
                "feature_dim": FINE_DIM,
                "feature_contract_version": FINE_CONTRACT_VERSION,
                "feature_names": feature_names,
                "embedding_dim": EMBEDDING_DIM,
                "normalization": {"method": "minmax", "min": 0.0, "max": 1.0},
                "serving_endpoint": "/v1/predict/fine",
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    training_data_path = output_dir / "training_interactions.csv"
    validate_interactions(interactions).to_csv(training_data_path, index=False)

    metadata_path = write_metadata(
        MetadataArgs(
            output_dir=output_dir,
            model_name="baseline_dcnv2_fine",
            version=args.version,
            dataset_path=training_data_path,
            feature_names=feature_names,
            metrics=last_metrics,
            artifact_files=[
                p.name
                for p in [onnx_path, feature_schema_path, training_data_path]
                if p.exists()
            ],
            artifacts={
                "serving_model": onnx_path.name,
                "feature_schema": feature_schema_path.name,
            },
            dataset={"dataset_id": dataset_id},
            stats={
                "num_interactions": int(len(interactions)),
                "num_features": FINE_DIM,
                "embedding_dim": EMBEDDING_DIM,
                **split_stats,
                "label_positive_counts": label_stats,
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
                "task_weights": DCNV2_TASK_WEIGHTS,
                "ctr_label_contract": "click_or_label_ctr",
                "feature_statistics_scope": "pre_cutoff_training_rows",
                "debias": getattr(args, "debias", "none"),
            },
            feature_contract_version=FINE_CONTRACT_VERSION,
        )
    )
    return onnx_path, metadata_path


def main(argv: Sequence[str] | None = None):
    """串联加载、时间切分、训练、评估、导出与 MLflow 记录的 CLI 入口。

    真实路径失败会传播；smoke 路径才允许确定性回退。所有输出写入 ``args.output_dir``，
    不会覆盖仓库内 canonical 契约文件。
    """
    args = parse_args(argv)

    if not HAS_TORCH:
        print("错误：torch 没装，没法训练 DCN-V2，请先 pip install torch")
        return

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    interactions, dataset_id, smoke_test = load_data(args)
    data = validate_interactions(interactions, min_rows=2)
    try:
        feature_train_idx, _ = time_based_split(data, val_ratio=DEFAULT_VAL_RATIO)
    except ValueError:
        # time_based_split 仅因时间轴不满足切分前提抛 ValueError；
        # smoke 模式允许确定性回退，真实训练路径原样传播。
        if not smoke_test:
            raise
        feature_train_idx, _ = deterministic_split(
            len(data),
            val_ratio=DEFAULT_VAL_RATIO,
            seed=args.seed,
        )
    x, y, feature_names, data = prepare_tensors(
        data,
        feature_stats_source=data.iloc[feature_train_idx],
    )

    # 位置偏差只在训练段拟合，权重再套到全表（验证段只用于评估，不参与梯度）。
    weights_tensor = None
    propensity_report: dict | None = None
    if args.debias == "ips":
        propensity = estimate_propensity(data.iloc[feature_train_idx])
        propensity_report = propensity.to_report()
        weights_array = ips_weights(data, propensity)
        weights_tensor = torch.tensor(weights_array, dtype=torch.float32)
        print(
            f"位置偏差：global_ctr={propensity.global_ctr:.4f} "
            f"propensity(1)={propensity.propensity_for(1):.3f} "
            f"propensity(深位)={propensity.propensity_for(propensity.max_position):.3f}"
        )

    train_loader, val_loader, train_idx, val_idx, split_strategy = build_dataloaders(
        x,
        y,
        interactions,
        args.batch_size,
        args.seed,
        allow_deterministic_fallback=smoke_test,
        weights=weights_tensor,
    )
    if not np.array_equal(train_idx, feature_train_idx):
        raise RuntimeError("Feature-statistics split does not match the training split")
    timestamps = pd.to_numeric(data["timestamp"], errors="raise")
    split_stats = {
        "split_strategy": split_strategy,
        "train_rows": int(len(train_idx)),
        "validation_rows": int(len(val_idx)),
        "train_timestamp_min": float(timestamps.iloc[train_idx].min()),
        "train_timestamp_max": float(timestamps.iloc[train_idx].max()),
        "validation_timestamp_min": float(timestamps.iloc[val_idx].min()),
        "validation_timestamp_max": float(timestamps.iloc[val_idx].max()),
    }
    if (
        not smoke_test
        and split_stats["train_timestamp_max"] > split_stats["validation_timestamp_min"]
    ):
        raise RuntimeError("时间切分失败：训练集时间晚于验证集")
    label_stats = {
        name: {
            "all": int(y[:, index].sum().item()),
            "train": int(y[train_idx, index].sum().item()),
            "validation": int(y[val_idx, index].sum().item()),
        }
        for index, name in enumerate(EVENT_LABELS)
    }

    print(
        f"在 {device} 上训练 DCN-V2，数据量 {len(x)}，特征维度 {FINE_DIM}，"
        f"批次大小 {args.batch_size}，训练轮数 {args.epochs}"
    )

    model = DCNV2(num_features=FINE_DIM, num_tasks=len(EVENT_LABELS)).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=args.lr)
    criterion = WeightedBCELoss(DCNV2_TASK_WEIGHTS)
    if device.type == "cuda":
        torch.cuda.reset_peak_memory_stats(device)
    training_started = time.perf_counter()

    mlflow_run = tracked_run("dcnv2_fine", args.version)
    last_metrics: dict[str, float] = {}

    with mlflow_run:
        log_params(
            {
                "num_features": FINE_DIM,
                "batch_size": args.batch_size,
                "epochs": args.epochs,
                "lr": args.lr,
                "model": "DCN-V2",
                "dataset_id": dataset_id,
                "synthetic_smoke_only": smoke_test,
                "debias": args.debias,
            }
        )

        for epoch in range(args.epochs):
            train_loss = train_epoch(model, train_loader, optimizer, criterion, device)
            last_metrics = evaluate(model, val_loader, device)
            slate = evaluate_slates(model, x, data, val_idx, device)
            last_metrics.update(
                {
                    "ndcg_at_10": slate["ndcg@10"],
                    "recall_at_10": slate["recall@10"],
                    "slate_coverage_at_10": slate["coverage@10"],
                }
            )
            print(
                f"Epoch {epoch + 1}/{args.epochs} - 损失: {train_loss:.4f}, "
                f"平均 AUC: {last_metrics['auc_mean']:.4f}, "
                f"NDCG@10: {slate['ndcg@10']:.4f}"
            )
            log_metrics({"train_loss": train_loss, **last_metrics}, step=epoch)

        if not smoke_test and float(slate.get("evaluated", 0.0)) < 0.5:
            raise RuntimeError(
                "验证段没有可评估的正例，NDCG/Recall 无定义；不要用 0 指标冒充训练结果"
            )

        if device.type == "cuda":
            torch.cuda.synchronize(device)
        training_seconds = time.perf_counter() - training_started
        last_metrics["train_loss"] = float(train_loss)
        split_stats.update(
            {
                "training_device": str(device),
                "training_seconds": float(training_seconds),
                "debias": args.debias,
                "position_bias": propensity_report,
                "peak_cuda_memory_bytes": (
                    int(torch.cuda.max_memory_allocated(device))
                    if device.type == "cuda"
                    else 0
                ),
                "cuda_device_name": (
                    torch.cuda.get_device_name(device)
                    if device.type == "cuda"
                    else None
                ),
            }
        )

        onnx_path, metadata_path = export_model(
            model=model,
            x=x,
            feature_names=feature_names,
            interactions=interactions,
            output_dir=args.output_dir,
            device=device,
            args=args,
            last_metrics=last_metrics,
            dataset_id=dataset_id,
            smoke_test=smoke_test,
            split_stats=split_stats,
            label_stats=label_stats,
        )

        for f in [onnx_path, metadata_path, args.output_dir / "feature_schema.json"]:
            if Path(f).exists():
                log_artifact(f, "bundle")
        log_model(
            # MLflow pt2 会重放 CPU ndarray 来推断 TensorSpec；ONNX 已导出完成，因此先把
            # registry 记录用的模型移到 CPU，避免 GPU 状态影响这次签名推断。
            model=model.cpu(),
            model_name="recsys-dcnv2-fine",
            model_dir=args.output_dir,
            metrics=last_metrics,
            register=not smoke_test,
            synthetic_smoke_only=smoke_test,
            tags={"dataset_id": dataset_id, "feature_dim": FINE_DIM},
            # ndarray 能生成明确 TensorSpec；直接传 Torch tensor 可能被推断为 Any，失去契约。
            input_example=x[:2].detach().cpu().numpy(),
        )

        print(f"模型导出到 {onnx_path}")
        print(f"元数据写到 {metadata_path}")


if __name__ == "__main__":
    main()
