"""用 batch 内 softmax 训练双塔召回基线。

默认温度固定为 0.07，导出向量按 128D pgvector 契约做 L2 归一化。默认配置沿用
「同 batch 其他物品即负例 + 只拿明确正反馈当正例」的基线语义，未点击曝光只参与
特征统计；要纠正曝光偏差必须显式打开下面三个开关：

- ``--item-vocab all``：物品词表覆盖训练窗口内的全部笔记，而不是只有正反馈过的
  笔记。否则「从没被互动过」的笔记永远没有向量，召回上限被人为压低。
- ``--negative-mode exposure``（或 ``mixed``）：为每条正例采样同用户「曝光了但没
  互动」的笔记当显式负例，比只用 batch 内负例更接近真实曝光分布。
- ``--debias ips``：按位置检视概率的倒数给正例加权，减轻「排得靠前所以被点」的
  位置偏差（见 ``exposure_bias`` 模块的识别假设）。
- ``--logq-correction``：按训练窗口内的曝光频率做 sampled softmax 纠偏，每列
  logit 减去 ``log q``，抑制高频物品因为在 batch 里被反复当负例而被压得过低。
- ``--export-min-positives``：导出时剔除训练窗口内正反馈次数不足 N 次的物品，
  避免零反馈物品占据召回候选。默认 0 表示不过滤。
- ``--export-include-cold-items``：导出阶段额外为「输入数据里出现、但不在训练
  词表」的笔记算向量（训练段特征 + 未训练的随机 ID embedding），把「物理上不
  可召回」变成「可召回」。这只补覆盖率，不承诺排序质量，见
  :func:`export_cold_note_selection`。

评估同时给出列表级 ``ndcg@k`` / ``recall@k``（按用户+时间戳还原请求），不再只看
行级命中率。Torch 可选导入，但训练、评估和导出 embedding 都需要它。
"""

from __future__ import annotations

import argparse
import json
import math
import warnings
from pathlib import Path
from typing import Callable, Sequence, TypedDict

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
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    POSITIVE_EVENT_TYPES,
    build_baseline_artifacts,
    deterministic_split,
    load_or_create_interactions,
    positive_mask,
    select_positive_interactions,
    time_based_split,
    validate_interactions,
    write_metadata,
)
from scripts.dataset_import import import_dataset
from scripts.exposure_bias import estimate_propensity, ips_weights
from scripts.mlflow_tracker import (
    tracked_run,
    log_artifact,
    log_metrics,
    log_model,
    log_params,
)
from scripts.ranking_metrics import slate_metrics
from scripts.two_tower_features import (
    NOTE_FEATURE_DIM,
    USER_FEATURE_DIM,
    build_note_features,
    build_user_features,
)


# 基线常量会在适用时写入 artifact metadata，便于复现实验。
# 特征宽度与构造口径由 two_tower_features 统一持有，塔维度直接跟随它。
USER_FEAT_DIM = USER_FEATURE_DIM
NOTE_FEAT_DIM = NOTE_FEATURE_DIM
TEMPERATURE = 0.07  # in-batch softmax 温度系数，0.07 是对比学习常用值
TOWER_HIDDEN_DIM = 128
EVAL_BATCH_SIZE = 256
# 文本数量级保护：in_batch_softmax_loss 的加权平均在权重全零时不能除零。
EPS = 1e-8

ITEM_VOCAB_CHOICES = ("positive", "all")
NEGATIVE_MODE_CHOICES = ("in_batch", "exposure", "mixed")
DEBIAS_CHOICES = ("none", "ips")
LR_SCHEDULER_CHOICES = ("none", "cosine")


def cosine_learning_rate(
    step: int, total_steps: int, base_lr: float, min_lr: float
) -> float:
    """按余弦曲线把学习率从 ``base_lr`` 退火到 ``min_lr``。

    Args:
        step: 已完成的 ``optimizer.step()`` 次数；0 表示还没更新过参数。
        total_steps: 计划总步数，等于 ``epochs × len(train_loader)``。
        base_lr: 起点学习率，即 ``--lr``。
        min_lr: 终点学习率，即 ``--min-lr``。

    Returns:
        float: 当前 step 的学习率。``total_steps <= 0``（空 loader）时退回
        ``base_lr``，``step`` 超出总步数时按终点值截断，不做外推。

    Note:
        起点恒为 ``base_lr``、终点恒为 ``min_lr``，中间单调不增。这里手写曲线
        而不依赖 torch 版本相关的 scheduler API，训练循环只需按 step 取当前值
        写回 param_group。
    """
    if total_steps <= 0:
        return float(base_lr)
    progress = min(max(step, 0) / total_steps, 1.0)
    return float(
        min_lr + 0.5 * (base_lr - min_lr) * (1.0 + math.cos(math.pi * progress))
    )


def build_lr_schedule(
    mode: str, total_steps: int, base_lr: float, min_lr: float
) -> Callable[[int], float] | None:
    """按 ``--lr-scheduler`` 生成 step→lr 的闭包；``none`` 返回 None。

    Args:
        mode: ``LR_SCHEDULER_CHOICES`` 之一。
        total_steps: 计划总步数。
        base_lr: 起点学习率。
        min_lr: 终点学习率。

    Returns:
        Callable[[int], float] | None: 输入已完成步数、返回当前学习率的闭包；
        ``none`` 时为 None，表示不干预学习率（保持原有恒定 lr 行为）。

    Raises:
        ValueError: mode 不在 ``LR_SCHEDULER_CHOICES`` 里。
    """
    if mode not in LR_SCHEDULER_CHOICES:
        raise ValueError(
            f"lr_scheduler 必须是 {LR_SCHEDULER_CHOICES} 之一，实际 {mode!r}"
        )
    if mode == "none":
        return None

    def schedule(step: int) -> float:
        """返回第 step 步之后应使用的学习率。"""
        return cosine_learning_rate(step, total_steps, base_lr, min_lr)

    return schedule


def apply_learning_rate(optimizer: "torch.optim.Optimizer", lr: float) -> None:
    """把学习率写回 optimizer 的每个 param_group，多 group 时保持一致。"""
    for group in optimizer.param_groups:
        group["lr"] = float(lr)


def validate_training_options(
    *, min_lr: float, grad_clip: float, lr_scheduler: str
) -> None:
    """校验学习率调度与梯度裁剪参数，非法值直接报错而不是静默忽略。

    Raises:
        ValueError: scheduler 取值未知、``min_lr`` 为负或 ``grad_clip`` 为负。
    """
    if lr_scheduler not in LR_SCHEDULER_CHOICES:
        raise ValueError(
            f"--lr-scheduler 必须是 {LR_SCHEDULER_CHOICES} 之一，实际 {lr_scheduler!r}"
        )
    if min_lr < 0:
        raise ValueError(f"--min-lr 不能为负，实际 {min_lr}")
    if grad_clip < 0:
        raise ValueError(f"--grad-clip 不能为负（0 表示关闭裁剪），实际 {grad_clip}")


def validate_correction_options(
    *, logq_alpha: float, export_min_positives: int
) -> None:
    """校验 logQ 纠偏与导出过滤参数，非法值直接报错而不是静默忽略。

    Args:
        logq_alpha: 候选采样概率的加性平滑项，0 表示不平滑。
        export_min_positives: 导出物品所需的最少正反馈次数，0 表示不过滤。

    Raises:
        ValueError: ``logq_alpha`` 为负（会让平滑概率变成负数，取对数无定义），
            或 ``export_min_positives`` 为负（阈值下限就是 0）。
    """
    if logq_alpha < 0:
        raise ValueError(f"--logq-alpha 不能为负，实际 {logq_alpha}")
    if export_min_positives < 0:
        raise ValueError(
            "--export-min-positives 不能为负（0 表示不过滤），"
            f"实际 {export_min_positives}"
        )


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
    pair_weights: np.ndarray
    negative_ids: np.ndarray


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

    def mask_cross_user_positives(
        logits: torch.Tensor, user_ids: torch.Tensor, fill: float = -1e4
    ) -> torch.Tensor:
        """把同一用户的其他正例列压到极小 logit，避免它们被当成负例。

        Args:
            logits: ``[B, C]`` 相似度矩阵，前 B 列是各行的正例。
            user_ids: ``[B]`` 用户下标。
            fill: 屏蔽位置使用的极小值。

        Returns:
            torch.Tensor: 屏蔽后的新张量（不原地修改入参）。

        Note:
            一个用户在一批里出现多条正例是正常现象（Qilin 平均每用户 13 条正例）。
            旧实现把它们当负例，等于教模型把用户自己喜欢的东西推开；这里只屏蔽
            「非对角线的同用户列」，对角线保持为目标。
        """
        batch = len(user_ids)
        same_user = user_ids.unsqueeze(0) == user_ids.unsqueeze(1)
        diagonal = torch.eye(batch, dtype=torch.bool, device=logits.device)
        blocked = same_user & ~diagonal
        if logits.size(1) > batch:
            padding = torch.zeros(
                (batch, logits.size(1) - batch), dtype=torch.bool, device=logits.device
            )
            blocked = torch.cat([blocked, padding], dim=1)
        return logits.masked_fill(blocked, fill)

    def in_batch_softmax_loss(
        user_vecs: torch.Tensor,
        note_vecs: torch.Tensor,
        temperature: float = TEMPERATURE,
        weights: torch.Tensor | None = None,
        log_q: torch.Tensor | None = None,
        user_ids: torch.Tensor | None = None,
    ) -> torch.Tensor:
        """在 batch 相似度矩阵上计算交叉熵。

        对角线配对是正例，其余位置是负例；重复或相关物品不会被 mask。传入
        ``weights`` 时按样本加权（IPS 纠偏就靠这里改变每条正例的贡献）。

        Args:
            user_vecs: ``[B, D]`` 用户向量。
            note_vecs: ``[B, D]`` 候选笔记向量，第 j 列是第 j 个候选类。
            temperature: softmax 温度。
            weights: ``[B]`` 样本权重，None 表示等权。
            log_q: ``[B]`` 每个候选类的 ``log`` 采样概率（或任何能广播到
                ``[B, B]`` 的形状）；None 表示不做纠偏，logits 与旧实现逐位一致。
            user_ids: ``[B]`` 每条样本的用户下标；给出时把「同一用户的其他正例」
                从负例里屏蔽掉。同一用户在一批里出现多条正例是正常现象，把它们
                当负例会教模型把用户自己喜欢的东西推开。

        Returns:
            torch.Tensor: 标量损失。

        Note:
            sampled softmax 纠偏把每列 logit 减去 ``log q_j``：候选被采样得越频繁
            （``q_j`` 越大），其 logit 被压得越低，抵消 batch 内高频物品被反复当作
            负例造成的过度惩罚。``log_q`` 必须按候选列给出，不能按 batch 内位置。
        """
        logits = torch.mm(user_vecs, note_vecs.T) / temperature
        if log_q is not None:
            logits = logits - log_q.to(device=logits.device, dtype=logits.dtype)
        if user_ids is not None:
            logits = mask_cross_user_positives(logits, user_ids)
        labels = torch.arange(len(user_vecs), dtype=torch.long, device=user_vecs.device)
        per_row = nn.functional.cross_entropy(logits, labels, reduction="none")
        if weights is None:
            return per_row.mean()
        weights = weights.to(per_row.device, dtype=per_row.dtype)
        return (per_row * weights).sum() / weights.sum().clamp_min(EPS)

    def exposure_softmax_loss(
        user_vecs: torch.Tensor,
        positive_vecs: torch.Tensor,
        negative_vecs: torch.Tensor,
        negative_mask: torch.Tensor,
        temperature: float = TEMPERATURE,
        weights: torch.Tensor | None = None,
        log_q: torch.Tensor | None = None,
        user_ids: torch.Tensor | None = None,
    ) -> torch.Tensor:
        """把「同用户曝光负例」拼进候选集后计算 softmax 交叉熵。

        Args:
            user_vecs: ``[B, D]`` 用户向量。
            positive_vecs: ``[B, D]`` 正例笔记向量。
            negative_vecs: ``[B, K, D]`` 每条正例的显式负例向量。
            negative_mask: ``[B, K]`` bool，False 表示该位置是补齐用的无效负例。
            temperature: softmax 温度。
            weights: ``[B]`` 样本权重，None 表示等权。
            log_q: ``[B + B*K]`` 与候选列一一对应的 ``log`` 采样概率（正例列在前、
                负例按 ``[B, K]`` 展平在后），None 表示不纠偏。
            user_ids: ``[B]`` 用户下标；给出时屏蔽「同一用户的其他正例」列。

        Returns:
            torch.Tensor: 标量损失。

        Note:
            候选列 = B 个正例 + B*K 个负例。第 i 行的目标是第 i 个正例；其它行的
            正例和全部负例都是负类。无效负例列被压到极小 logit，等价于不参与。
            纠偏先按列减 ``log_q``、再压无效列，所以补齐位置不会因为减了 log_q
            而重新变得可被选中。
        """
        batch = positive_vecs.size(0)
        flat_negatives = negative_vecs.reshape(batch * negative_vecs.size(1), -1)
        candidates = torch.cat([positive_vecs, flat_negatives], dim=0)
        logits = torch.mm(user_vecs, candidates.T) / temperature
        if log_q is not None:
            logits = logits - log_q.to(device=logits.device, dtype=logits.dtype)
        if user_ids is not None:
            logits = mask_cross_user_positives(logits, user_ids)
        if negative_vecs.size(1):
            padded = ~negative_mask.reshape(-1).to(torch.bool)
            if bool(padded.any()):
                invalid_columns = batch + torch.nonzero(padded, as_tuple=False).flatten()
                logits[:, invalid_columns] = -1e4
        labels = torch.arange(batch, dtype=torch.long, device=user_vecs.device)
        per_row = nn.functional.cross_entropy(logits, labels, reduction="none")
        if weights is None:
            return per_row.mean()
        weights = weights.to(per_row.device, dtype=per_row.dtype)
        return (per_row * weights).sum() / weights.sum().clamp_min(EPS)

    class InteractionDataset(torch.utils.data.Dataset):
        """交互数据集，返回用户/笔记的 id、特征、样本权重与显式负例索引。"""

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
            self.weights = torch.tensor(encoded["pair_weights"], dtype=torch.float32)
            self.negative_ids = torch.tensor(
                encoded["negative_ids"], dtype=torch.long
            ).reshape(len(self.user_ids), -1)

        def __len__(self) -> int:
            """返回交互样本数。"""
            return len(self.user_ids)

        def __getitem__(
            self, idx: int
        ) -> tuple[torch.Tensor, ...]:
            """按索引返回一条样本的全部张量字段。"""
            return (
                self.user_ids[idx],
                self.user_feats[idx],
                self.note_ids[idx],
                self.note_feats[idx],
                self.weights[idx],
                self.negative_ids[idx],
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
    parser.add_argument(
        "--lr-scheduler",
        choices=LR_SCHEDULER_CHOICES,
        default="none",
        help="cosine 表示按 epochs × 步数把学习率从 --lr 余弦退火到 --min-lr",
    )
    parser.add_argument(
        "--min-lr",
        type=float,
        default=1e-5,
        help="cosine 调度的终点学习率",
    )
    parser.add_argument(
        "--grad-clip",
        type=float,
        default=0.0,
        help="梯度 L2 范数裁剪阈值；0 表示关闭裁剪",
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument(
        "--item-vocab",
        choices=ITEM_VOCAB_CHOICES,
        default="positive",
        help="物品词表口径；all 表示训练窗口内曝光过的笔记都进词表",
    )
    parser.add_argument(
        "--negative-mode",
        choices=NEGATIVE_MODE_CHOICES,
        default="in_batch",
        help="负例来源；exposure/mixed 需要 --item-vocab all",
    )
    parser.add_argument(
        "--negatives-per-positive",
        type=int,
        default=1,
        help="每条正例采样几个同用户曝光负例",
    )
    parser.add_argument(
        "--min-item-exposures",
        type=int,
        default=1,
        help="物品最少曝光数；低于它的笔记不进词表（all 口径建议 5）",
    )
    parser.add_argument(
        "--debias",
        choices=DEBIAS_CHOICES,
        default="none",
        help="ips 表示按位置检视概率的倒数加权正例",
    )
    parser.add_argument(
        "--logq-correction",
        action="store_true",
        help="按训练窗口内曝光频率做 sampled softmax 纠偏（logit 减 log q）",
    )
    parser.add_argument(
        "--logq-alpha",
        type=float,
        default=1.0,
        help="logQ 纠偏的加性平滑项，避免曝光为 0 的物品 log(0)",
    )
    parser.add_argument(
        "--export-min-positives",
        type=int,
        default=0,
        help="导出时剔除训练窗口内正反馈次数低于该值的物品；0 表示不过滤",
    )
    parser.add_argument(
        "--export-include-cold-items",
        action="store_true",
        help=(
            "额外为输入数据里出现但不在训练词表的笔记导出向量（补召回覆盖率）；"
            "这些向量来自训练段特征 + 未训练的随机 ID embedding，排序质量无保证"
        ),
    )
    parser.add_argument(
        "--skip-baseline-tables",
        action="store_true",
        help="跳过 baseline_tables 生成（百万行真实数据下 500 维特征帧写入很慢）",
    )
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
    *,
    item_vocab: str = "positive",
    pair_weights: np.ndarray | None = None,
    min_item_exposures: int = 1,
) -> EncodedInteractions:
    """用训练段统计构造特征，并把其中的正反馈编码成模型训练配对。

    Args:
        interactions: 规范交互 DataFrame，提供特征统计与词表来源。
        positive_pairs: 可选的显式正例对；None 时从交互中按共享召回
            正例语义（排除 view）自动选取。
        item_vocab: ``positive`` 只把正反馈过的笔记放进物品词表（旧基线口径）；
            ``all`` 把训练窗口内所有曝光过的笔记都放进词表，避免「没被互动过
            的笔记永远没有向量」。线上召回需要后者。
        pair_weights: 与正例对一一对应的样本权重；None 表示等权。
        min_item_exposures: 物品最少曝光数；低于它的笔记不进词表（``item_vocab=all``
            时尤其重要：Qilin 有一半笔记只曝光过一次，全量词表会让 embedding 表
            和优化器状态膨胀十倍，却学不出可用向量）。

    Returns:
        EncodedInteractions: 含双侧 ID 映射、特征矩阵、正例对索引与
            原始数据的编码结果字典。

    Raises:
        ValueError: 明确正反馈不足 2 条（view 曝光不能作为双塔正例）、物品
            词表口径未知、或权重长度与正例对不一致。

    Note:
        词表按排序后顺序构建，保证跨 run 一致；``positive`` 口径下未出现在
        正例中的笔记不进入词表（防止未点击曝光成为对角线正例）。
    """
    data = validate_interactions(interactions, min_rows=1)
    pairs = select_positive_interactions(
        data if positive_pairs is None else positive_pairs
    )
    if len(pairs) < 2:
        raise ValueError("双塔训练至少需要 2 条明确正反馈，view 曝光不能作为正例")
    if item_vocab not in ITEM_VOCAB_CHOICES:
        raise ValueError(
            f"item_vocab 必须是 {ITEM_VOCAB_CHOICES} 之一，实际 {item_vocab!r}"
        )

    if pair_weights is None:
        weights = np.ones(len(pairs), dtype=np.float64)
    else:
        weights = np.asarray(pair_weights, dtype=np.float64)
        if weights.shape[0] != len(pairs):
            raise ValueError(
                f"pair_weights 长度 {weights.shape[0]} 与正例对 {len(pairs)} 不一致"
            )
        weights = np.clip(weights, EPS, None)

    if item_vocab == "all":
        note_values = sorted(data["note_id"].astype(str).unique())
    else:
        note_values = sorted(pairs["note_id"].astype(str).unique())

    if min_item_exposures > 1:
        exposure_counts = data["note_id"].astype(str).value_counts()
        keep = set(exposure_counts[exposure_counts >= min_item_exposures].index)
        note_values = [value for value in note_values if value in keep]
        keep_mask = pairs["note_id"].astype(str).isin(keep).to_numpy()
        pairs = pairs.loc[keep_mask].reset_index(drop=True)
        weights = weights[keep_mask]
        if len(pairs) < 2:
            raise ValueError(
                f"按 min_item_exposures={min_item_exposures} 剪枝后正例不足 2 条"
            )

    user_values = sorted(pairs["user_id"].astype(str).unique())
    user_to_idx = {v: i for i, v in enumerate(user_values)}
    note_to_idx = {v: i for i, v in enumerate(note_values)}

    # 特征口径集中在 scripts/two_tower_features.py：曝光/请求做 log1p 归一、六标签
    # 转化率做贝叶斯平滑、点击率按位置偏差做 IPS 纠偏，并用时间戳给出新鲜度与
    # 用户时段偏好。这里只负责按词表顺序取矩阵，避免训练脚本再散落第二套公式。
    user_feats = build_user_features(data, user_values)
    note_feats = build_note_features(data, note_values)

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
        "pair_weights": weights,
        # 负例由 build_exposure_negatives 在选定 --negative-mode 后填充；
        # 默认空二维数组表示「只用 batch 内负例」。
        "negative_ids": np.zeros((len(pairs), 0), dtype=np.int64),
    }


def build_exposure_negatives(
    data: pd.DataFrame,
    encoded: EncodedInteractions,
    *,
    negatives_per_positive: int = 1,
    seed: int = DEFAULT_SEED,
) -> np.ndarray:
    """为每条正例采样同用户「曝光未互动」的笔记作为显式负例。

    为什么不用随机全库负例：随机负例大多是用户根本不可能看到的笔记，模型只需学会
    「热门 vs 冷门」就能把它们分开，学不到细粒度偏好。曝光负例来自同一个用户的真实
    候选集，与正例同分布，梯度更有信息量。

    Args:
        data: 训练段交互表（含曝光负例行）。
        encoded: :func:`encode_interactions` 的输出，提供词表与正例对。
        negatives_per_positive: 每条正例采几个负例；0 表示不采。
        seed: 采样随机种子，保证同一数据与参数下可复现。

    Returns:
        np.ndarray: 形状 ``[len(正例对), negatives_per_positive]`` 的笔记索引；
        某用户没有曝光负例时该行填 -1，由训练循环 mask 掉，不参与损失。

    Raises:
        ValueError: 负例数为负。
    """
    if negatives_per_positive < 0:
        raise ValueError("negatives_per_positive 不能为负")
    pairs = encoded["positive_pairs"]
    if negatives_per_positive == 0 or len(pairs) == 0:
        return np.full((len(pairs), max(negatives_per_positive, 0)), -1, dtype=np.int64)

    mask = positive_mask(data)
    negatives = data.loc[~mask]
    note_index = encoded["note_to_idx"]
    negative_by_user: dict[str, np.ndarray] = {}
    if len(negatives):
        for user_id, group in negatives.groupby(negatives["user_id"].astype(str)):
            mapped = group["note_id"].astype(str).map(note_index).dropna()
            if len(mapped):
                negative_by_user[str(user_id)] = mapped.to_numpy(dtype=np.int64)

    pair_users = pairs["user_id"].astype(str).to_numpy()
    result = np.full((len(pairs), negatives_per_positive), -1, dtype=np.int64)
    rng = np.random.default_rng(seed)
    # 按用户分组采样：用户数量级远小于正例数，循环用户的成本可以接受。
    for user_id in np.unique(pair_users):
        rows = np.flatnonzero(pair_users == user_id)
        pool = negative_by_user.get(str(user_id))
        if pool is None or len(pool) == 0:
            continue
        picks = rng.integers(0, len(pool), size=(len(rows), negatives_per_positive))
        result[rows] = pool[picks]
    return result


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


def candidate_log_q(
    data: pd.DataFrame, note_to_idx: dict[str, int], *, alpha: float = 1.0
) -> np.ndarray:
    """按训练窗口内的曝光频率估计每个候选物品的 ``log`` 采样概率。

    采样分布用「全部曝光行」计数（不是只看正反馈）：batch 内的负例来自曝光分布，
    softmax 的候选先验必须与这个分布一致，否则高频物品会因为反复出现在负例列上
    被系统性地压低（Qilin 上表现为 item 平均余弦与 log1p(曝光数) 强负相关）。

    Args:
        data: 训练段交互表，行级曝光事实。
        note_to_idx: 物品词表（真实 note id → 词表下标），决定向量顺序与长度 V。
        alpha: 加性平滑项，``q_i = (count_i + alpha) / (sum(count) + alpha * V)``；
            避免零曝光物品 ``log(0)``，也让分布向均匀回退。

    Returns:
        np.ndarray: 形状 ``[V]`` 的 float32 ``log q``，按词表下标对齐，指数后求和为 1。

    Raises:
        ValueError: ``alpha`` 为负。
    """
    if alpha < 0:
        raise ValueError(f"logq alpha 不能为负，实际 {alpha}")
    vocab_size = len(note_to_idx)
    if vocab_size == 0:
        return np.zeros(0, dtype=np.float32)
    mapped = data["note_id"].astype(str).map(note_to_idx).dropna()
    counts = np.bincount(
        mapped.to_numpy(dtype=np.int64), minlength=vocab_size
    ).astype(np.float64)
    probabilities = (counts + alpha) / (counts.sum() + alpha * vocab_size)
    return np.log(probabilities).astype(np.float32)


def export_note_selection(
    encoded: EncodedInteractions, min_positives: int = 0
) -> tuple[np.ndarray, dict[str, int], int]:
    """按训练窗口内的正反馈次数筛选导出物品，并给出重映射后的词表。

    Args:
        encoded: :func:`encode_interactions` 的输出。
        min_positives: 导出所需的最少正反馈次数；0 表示不过滤。

    Returns:
        tuple[np.ndarray, dict[str, int], int]: 保留下来的原词表下标（升序，与
        ``note_embeddings.npy`` 行严格一一对应）、重映射后的 ``note_id → 行号``
        以及被剔除的物品数。

    Raises:
        ValueError: ``min_positives`` 为负。

    Note:
        正反馈口径复用 ``positive_mask``，与训练正例、曝光负例完全一致；用户侧
        词表与向量不受影响。
    """
    if min_positives < 0:
        raise ValueError(f"export_min_positives 不能为负，实际 {min_positives}")
    note_to_idx = encoded["note_to_idx"]
    vocab_size = len(note_to_idx)
    if vocab_size == 0:
        return np.zeros(0, dtype=np.int64), {}, 0

    counts = np.zeros(vocab_size, dtype=np.int64)
    data = encoded["data"]
    if len(data):
        mapped = (
            data.loc[positive_mask(data), "note_id"]
            .astype(str)
            .map(note_to_idx)
            .dropna()
        )
        indices = mapped.to_numpy(dtype=np.int64)
        if indices.size:
            counts += np.bincount(indices, minlength=vocab_size)

    kept_indices = np.flatnonzero(counts >= int(min_positives)).astype(np.int64)
    index_note = {value: key for key, value in note_to_idx.items()}
    exported_mapping = {
        index_note[int(vocab_index)]: row
        for row, vocab_index in enumerate(kept_indices)
    }
    return kept_indices, exported_mapping, int(vocab_size - len(kept_indices))


def export_cold_note_selection(
    encoded: EncodedInteractions,
    interactions: pd.DataFrame,
    *,
    min_positives: int = 0,
) -> tuple[list[str], np.ndarray]:
    """挑出「输入数据里出现、但不在训练词表」的笔记，并按训练段特征排好序。

    Qilin 上有 62% 的验证段正反馈物品因为训练窗口曝光太少而不在词表里，物理上
    不可召回。笔记塔是特征驱动的，这类物品即使没有 ID embedding 也能前向出向量，
    所以导出时可以把它们追加进候选集。

    Args:
        encoded: :func:`encode_interactions` 的输出，提供训练词表与训练段数据。
        interactions: 全量输入交互表（训练段 + 验证段），冷物品的候选来源。只用它
            的 ``note_id``，标签不参与任何统计，因此不构成验证段泄漏。
        min_positives: 与 ``--export-min-positives`` 对齐的导出门槛；``> 0`` 时
            冷物品的正反馈次数必然是 0，直接返回空——否则等于把刚被该门槛剔除的
            零反馈物品又悄悄放回候选集。

    Returns:
        tuple[list[str], np.ndarray]: (按 ``note_id`` 升序的冷物品 id 列表,
        ``[len(冷物品), NOTE_FEAT_DIM]`` float32 特征矩阵)。特征由
        ``build_note_features(encoded["data"], ...)`` 给出：训练段完全没有该物品
        的行时，计数维度是 0、转化率维度退到全局先验，与词表里其他零曝光物品
        同口径，这是预期行为，不另造特征。

    Note:
        冷物品没有参与过训练，导出时只能给一个**未经训练的随机 ID embedding**
        （见 ``_export_embeddings``）。因此这些向量只能保证物品「能被检索到」，
        不保证「能被排到前面」：训练段零曝光的冷物品只剩一个随机方向，排序质量
        可能很差。另外它们进过训练窗口后再导出，向量会整体变化，在线索引需要
        按 bundle 版本刷新，不能沿用旧缓存。
    """
    if min_positives < 0:
        raise ValueError(f"export_min_positives 不能为负，实际 {min_positives}")
    if min_positives > 0:
        return [], np.zeros((0, NOTE_FEAT_DIM), dtype=np.float32)
    known = set(encoded["note_to_idx"])
    present = sorted(
        {str(value) for value in interactions["note_id"].astype(str).unique()}
    )
    cold_values = [value for value in present if value not in known]
    if not cold_values:
        return [], np.zeros((0, NOTE_FEAT_DIM), dtype=np.float32)
    features = build_note_features(encoded["data"], cold_values)
    return cold_values, np.asarray(features, dtype=np.float32)


if HAS_TORCH:

    def _train_one_epoch(
        model: TwoTower,
        loader: torch.utils.data.DataLoader,
        optimizer: torch.optim.Optimizer,
        device: torch.device,
        *,
        negative_mode: str = "in_batch",
        all_note_feats: torch.Tensor | None = None,
        log_q: torch.Tensor | None = None,
        grad_clip: float = 0.0,
        lr_schedule: Callable[[int], float] | None = None,
        start_step: int = 0,
    ) -> float:
        """执行一个训练 epoch 的对比学习。

        Args:
            model: 双塔模型。
            loader: 产出 (用户 id、用户特征、笔记 id、笔记特征、权重、负例索引) 的加载器。
            optimizer: 参数更新器。
            device: 训练设备。
            negative_mode: ``in_batch`` 只用 batch 内负例；``exposure`` 只用显式
                曝光负例；``mixed`` 两者各占一半。
            all_note_feats: 物品特征全量表，``exposure``/``mixed`` 时按负例索引
                取值；``in_batch`` 模式可为 None。
            log_q: ``[物品词表大小]`` 的 ``log`` 候选采样概率，按真实物品下标 gather
                到候选列做 sampled softmax 纠偏；None 表示不纠偏（旧行为）。
            grad_clip: 梯度 L2 范数裁剪阈值；``> 0`` 时在 backward 后、step 前裁剪，
                0 表示不裁剪。
            lr_schedule: 输入已完成步数、返回当前学习率的闭包；None 表示学习率恒定
                （``--lr-scheduler none``）。
            start_step: 本 epoch 开始前已完成的 ``optimizer.step()`` 次数，用于让
                cosine 调度跨 epoch 连续。

        Returns:
            float: 本 epoch 平均 loss；无 batch 时返回 0.0。

        Raises:
            ValueError: 需要显式负例却没有提供物品特征表。

        Note:
            副作用：更新模型参数；梯度清零/反传/裁剪/学习率写回都在本函数内完成。
        """
        if negative_mode != "in_batch" and all_note_feats is None:
            raise ValueError("exposure/mixed 负例模式必须提供 all_note_feats")
        if log_q is not None:
            log_q = log_q.to(device=device, dtype=torch.float32)
        model.train()
        total_loss = 0.0
        batches = 0
        completed_steps = start_step
        for user_ids, user_feats, note_ids, note_feats, weights, neg_ids in loader:
            user_ids = user_ids.to(device)
            user_feats = user_feats.to(device)
            note_ids = note_ids.to(device)
            note_feats = note_feats.to(device)
            weights = weights.to(device)
            neg_ids = neg_ids.to(device)

            # 纠偏项必须按真实物品下标 gather：batch 内位置与物品下标无关。
            batch_log_q = None if log_q is None else log_q[note_ids]

            optimizer.zero_grad()
            user_vecs = model.forward_user(user_ids, user_feats)
            note_vecs = model.forward_note(note_ids, note_feats)
            loss = in_batch_softmax_loss(
                user_vecs, note_vecs, weights=weights, log_q=batch_log_q, user_ids=user_ids
            )

            if negative_mode != "in_batch" and neg_ids.size(1):
                valid = neg_ids >= 0
                if bool(valid.any()):
                    safe_ids = neg_ids.clamp_min(0)
                    gathered = all_note_feats[safe_ids]
                    negative_vecs = model.forward_note(
                        safe_ids.reshape(-1), gathered.reshape(-1, gathered.size(-1))
                    ).reshape(user_vecs.size(0), neg_ids.size(1), -1)
                    candidate_log_q = None
                    if log_q is not None:
                        # 候选列顺序与 exposure_softmax_loss 内部一致：正例在前。
                        # 补齐的无效负例位置填 0，反正随后会被压到 -1e4。
                        negative_log_q = torch.where(
                            valid, log_q[safe_ids], torch.zeros_like(log_q[safe_ids])
                        )
                        candidate_log_q = torch.cat(
                            [batch_log_q, negative_log_q.reshape(-1)]
                        )
                    exposure_loss = exposure_softmax_loss(
                        user_vecs,
                        note_vecs,
                        negative_vecs,
                        valid,
                        weights=weights,
                        log_q=candidate_log_q,
                        user_ids=user_ids,
                    )
                    loss = (
                        exposure_loss
                        if negative_mode == "exposure"
                        else 0.5 * (loss + exposure_loss)
                    )

            loss.backward()
            if grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), grad_clip)
            optimizer.step()
            if lr_schedule is not None:
                completed_steps += 1
                apply_learning_rate(optimizer, lr_schedule(completed_steps))

            total_loss += float(loss.item())
            batches += 1
        return total_loss / max(batches, 1)

    def _slate_evaluation(
        model: TwoTower,
        encoded: EncodedInteractions,
        validation_data: pd.DataFrame,
        device: torch.device,
        k: int = 10,
    ) -> dict[str, float]:
        """把验证段曝光还原成请求，计算列表级 NDCG@K / Recall@K。

        与行级命中率的区别：同一请求内的曝光互相比较，衡量的是「排序把用户真正
        互动的笔记排到多前」，更接近线上消费方式。冷启动用户/笔记（训练词表里
        没有）无法打分，按行丢弃并回报比例，不伪造成 0 分。
        """
        label_column = (
            "label_ctr" if "label_ctr" in validation_data.columns else None
        )
        frame = validation_data.copy()
        user_index = frame["user_id"].astype(str).map(encoded["user_to_idx"])
        note_index = frame["note_id"].astype(str).map(encoded["note_to_idx"])
        known = user_index.notna() & note_index.notna()
        if not bool(known.any()):
            return {
                "scored_rows": 0.0,
                "known_row_ratio": 0.0,
                "evaluated": 0.0,
                "ndcg@10": 0.0,
                "recall@10": 0.0,
                "coverage@10": 0.0,
            }

        frame = frame.loc[known].reset_index(drop=True)
        user_index = user_index.loc[known].to_numpy(dtype=np.int64)
        note_index = note_index.loc[known].to_numpy(dtype=np.int64)
        if label_column is None:
            frame["label_ctr"] = (
                frame["event_type"].astype(str).eq("click").astype(np.float64)
            )

        model.eval()
        note_vectors = _note_vectors(model, encoded, device)
        scores = np.zeros(len(frame), dtype=np.float64)
        with torch.no_grad():
            for start in range(0, len(frame), EVAL_BATCH_SIZE):
                end = start + EVAL_BATCH_SIZE
                user_tensor = torch.as_tensor(
                    user_index[start:end], dtype=torch.long, device=device
                )
                user_feats = torch.as_tensor(
                    encoded["all_user_features"][user_index[start:end]],
                    dtype=torch.float32,
                    device=device,
                )
                note_tensor = torch.as_tensor(
                    note_index[start:end], dtype=torch.long, device=device
                )
                user_vecs = model.forward_user(user_tensor, user_feats)
                note_vecs = note_vectors[note_tensor]
                scores[start:end] = (
                    (user_vecs * note_vecs).sum(dim=1).cpu().numpy()
                )

        frame["score"] = scores
        # 有 request_id 就按真实请求分组；否则退回 (用户, 时间戳) 的近似。
        # Qilin 的 request_timestamp 是逐物品交互时间，退回近似会把一次请求拆成
        # 多组、把指标算成「成对比较」，因此适配器能提供请求键时必须用它。
        group_columns = (
            ("request_id",) if "request_id" in frame.columns else ("user_id", "timestamp")
        )
        # 验证段一个正例都没有时列表指标无定义：合成 smoke 数据的事件循环很容易
        # 让最后一段全是 view。这里显式返回 0 并把 evaluated=False 带出去，真实
        # 数据训练在 main 里会把它升级成硬失败，避免「指标 0」被当成效果差。
        if not bool((frame[label_column or "label_ctr"].to_numpy() > 0).any()):
            return {
                "scored_rows": float(len(frame)),
                "known_row_ratio": float(known.mean()),
                "evaluated": 0.0,
                "ndcg@10": 0.0,
                "recall@10": 0.0,
                "coverage@10": 0.0,
            }
        metrics = slate_metrics(
            frame,
            score_column="score",
            label_column=label_column or "label_ctr",
            group_columns=group_columns,
            k_values=(k,),
        )
        metrics["scored_rows"] = float(len(frame))
        metrics["known_row_ratio"] = float(known.mean())
        metrics["evaluated"] = 1.0
        return {key: float(value) for key, value in metrics.items()}

    def _note_vectors(
        model: TwoTower, encoded: EncodedInteractions, device: torch.device
    ) -> torch.Tensor:
        """分批算全量物品向量，避免一次前向把显存/内存打满。"""
        vectors: list[torch.Tensor] = []
        total_notes = len(encoded["note_to_idx"])
        with torch.no_grad():
            for start in range(0, total_notes, EVAL_BATCH_SIZE * 8):
                end = min(start + EVAL_BATCH_SIZE * 8, total_notes)
                ids = torch.arange(start, end, dtype=torch.long, device=device)
                feats = torch.as_tensor(
                    encoded["all_note_features"][start:end],
                    dtype=torch.float32,
                    device=device,
                )
                vectors.append(model.forward_note(ids, feats))
        if not vectors:
            return torch.zeros((0, EMBEDDING_DIM), device=device)
        return torch.cat(vectors, dim=0)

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

    def _untrained_note_vectors(
        model: TwoTower,
        features: np.ndarray,
        device: torch.device,
        seed: int,
    ) -> np.ndarray:
        """用「未训练的随机 ID embedding」给冷物品前向出向量。

        Args:
            model: 训练完成的双塔模型（只借笔记塔与 BatchNorm 的运行统计）。
            features: ``[N, NOTE_FEAT_DIM]`` 冷物品侧特征。
            device: 推理设备。
            seed: 随机 ID embedding 的种子，保证同一 run 重复导出得到同样结果。

        Returns:
            np.ndarray: ``[N, embedding_dim]`` float32，单位 L2 范数，与
            ``forward_note`` 的输出口径一致。

        Note:
            冷物品没有进过优化器，给它做 ``nn.Embedding`` 的行是不存在也拿不到的；
            这里显式抽一组 ``N(0,1)`` 噪声当作「初始化后从未更新」的 embedding，
            不假装它被训练过，也不改动模型的 ``note_emb`` 参数表。用独立
            ``torch.Generator`` 而不是全局 RNG，导出失败重试或重复导出都不会扰动
            训练期随机状态。噪声按 ``features`` 的行序抽取，因此同一次导出内是一一
            对应的；冷物品集合变化时（多一个或少一个）随机行会整体平移，这是「未
            训练 embedding」的固有含义，不是 bug。质量提醒：特征接近 0 的冷物品
            几乎只剩这个随机方向，向量只提升覆盖率，不提升排序。
        """
        if len(features) == 0:
            return np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
        generator = torch.Generator().manual_seed(int(seed))
        # 在 CPU 上抽样再搬到目标设备：CUDA Generator 的随机流与 CPU 不同，
        # 固定 CPU 才能让同一 seed 在两种设备上导出同样的向量。
        cold_embedding = torch.randn(
            len(features), EMBEDDING_DIM, generator=generator
        ).to(device)
        model.eval()
        with torch.no_grad():
            note_feats = torch.as_tensor(features, dtype=torch.float32, device=device)
            out = model.note_tower(torch.cat([cold_embedding, note_feats], dim=1))
            return (
                nn.functional.normalize(out, p=2, dim=1).cpu().numpy().astype(np.float32)
            )

    def _export_embeddings(
        model: TwoTower,
        encoded: EncodedInteractions,
        output_dir: Path,
        device: torch.device,
        note_indices: np.ndarray | None = None,
        extra_note_features: np.ndarray | None = None,
        extra_seed: int = DEFAULT_SEED,
    ) -> tuple[Path, Path]:
        """导出用户和笔记 embedding 为 npy 文件，给召回服务用。

        Args:
            model: 训练完成的双塔模型。
            encoded: 编码结果，提供全量词表与特征。
            output_dir: 输出目录，必须已存在。
            device: 推理设备。
            note_indices: 需要导出的原词表下标（升序）；None 表示导出全部物品。
                传 :func:`export_note_selection` 的返回值即可做候选门控。
            extra_note_features: ``[N, NOTE_FEAT_DIM]`` 追加在词表物品之后的冷物品
                特征（``export_cold_note_selection`` 的返回值）；None 或空数组表示
                不追加，导出内容与旧实现逐位一致。
            extra_seed: 冷物品随机 ID embedding 的种子，同一 seed 下导出确定。

        Returns:
            tuple[Path, Path]: (user_embeddings.npy 路径, note_embeddings.npy
            路径)；行序为 ``note_indices`` 顺序（默认即词表索引）、其后按传入顺序
            接冷物品行，供 pgvector 按索引写入。

        Note:
            副作用：向 output_dir 写入两个 npy 文件（覆盖同名文件）；
            推理在 no_grad 下分批执行以控制显存峰值。只前向被保留的物品，
            保证 npy 行数与导出映射条目数严格一致，不留悬空映射。冷物品行必须由
            调用方按同一顺序写进 ``id_mapping``，否则行号会错位。
        """
        if note_indices is None:
            note_indices = np.arange(len(encoded["note_to_idx"]), dtype=np.int64)
        note_indices = np.asarray(note_indices, dtype=np.int64)
        extra_features = (
            np.zeros((0, NOTE_FEAT_DIM), dtype=np.float32)
            if extra_note_features is None
            else np.asarray(extra_note_features, dtype=np.float32)
        )
        model.eval()
        with torch.no_grad():
            all_user_ids = torch.arange(
                len(encoded["user_to_idx"]), dtype=torch.long, device=device
            )
            all_user_feats = torch.tensor(
                encoded["all_user_features"], dtype=torch.float32, device=device
            )
            user_emb = model.forward_user(all_user_ids, all_user_feats).cpu().numpy()

            note_ids = torch.as_tensor(note_indices, dtype=torch.long, device=device)
            note_feats = torch.as_tensor(
                encoded["all_note_features"][note_indices],
                dtype=torch.float32,
                device=device,
            )
            note_emb = model.forward_note(note_ids, note_feats).cpu().numpy()

        if len(extra_features):
            note_emb = np.concatenate(
                [
                    note_emb,
                    _untrained_note_vectors(model, extra_features, device, extra_seed),
                ],
                axis=0,
            )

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
    validate_training_options(
        min_lr=args.min_lr,
        grad_clip=args.grad_clip,
        lr_scheduler=args.lr_scheduler,
    )
    validate_correction_options(
        logq_alpha=args.logq_alpha,
        export_min_positives=args.export_min_positives,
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

    if args.negative_mode != "in_batch" and args.item_vocab != "all":
        raise ValueError(
            "exposure/mixed 负例来自曝光表，必须配合 --item-vocab all；"
            "否则未互动的笔记不在词表里，负例会被全部丢弃"
        )

    # 位置偏差模型只在训练段拟合，避免把验证段的展示策略泄漏进训练。
    propensity_report: dict[str, object] | None = None
    pair_weights: np.ndarray | None = None
    if args.debias == "ips":
        propensity = estimate_propensity(train_data)
        weights_full = ips_weights(train_data, propensity)
        pair_weights = weights_full[positive_mask(train_data)]
        propensity_report = propensity.to_report()
        print(
            "位置偏差："
            f"global_ctr={propensity.global_ctr:.4f} "
            f"propensity(1)={propensity.propensity_for(1):.3f} "
            f"propensity(深位)={propensity.propensity_for(propensity.max_position):.3f}"
        )

    encoded = encode_interactions(
        train_data,
        item_vocab=args.item_vocab,
        pair_weights=pair_weights,
        min_item_exposures=args.min_item_exposures,
    )
    if args.negative_mode != "in_batch":
        encoded["negative_ids"] = build_exposure_negatives(
            train_data,
            encoded,
            negatives_per_positive=args.negatives_per_positive,
            seed=args.seed,
        )
        coverage = float((encoded["negative_ids"] >= 0).any(axis=1).mean())
        print(f"曝光负例覆盖：{coverage:.3f} 的正例至少有一条同用户负例")
    evaluation = encode_evaluation_pairs(validation_data, encoded)

    # logQ 纠偏的候选采样分布只在训练窗口内估计，按真实物品下标对齐词表。
    log_q_tensor: torch.Tensor | None = None
    if args.logq_correction:
        log_q_values = candidate_log_q(
            train_data, encoded["note_to_idx"], alpha=args.logq_alpha
        )
        log_q_tensor = torch.as_tensor(log_q_values, dtype=torch.float32, device=device)
        print(
            f"logQ 纠偏：alpha={args.logq_alpha:g}，候选概率范围 "
            f"q_min={math.exp(float(log_q_values.min())):.3e} "
            f"q_max={math.exp(float(log_q_values.max())):.3e}"
        )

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

    # 调度总步数按 epochs × 每 epoch 的 batch 数（ceil(len(dataset)/batch)）计算，
    # 与训练循环实际执行的 optimizer.step() 次数一致。
    steps_per_epoch = len(train_loader)
    total_steps = args.epochs * steps_per_epoch
    lr_schedule = build_lr_schedule(
        args.lr_scheduler, total_steps, args.lr, args.min_lr
    )

    mlflow_run = tracked_run("two_tower_retrieval", args.version)

    print(
        f"在 {device} 上训练双塔模型，用户数 {len(encoded['user_to_idx'])}，"
        f"笔记数 {len(encoded['note_to_idx'])}，数据量 {len(dataset)}"
    )
    if lr_schedule is not None:
        print(
            f"学习率调度 cosine：{args.lr:g} → {args.min_lr:g}，共 {total_steps} 步"
        )
    if args.grad_clip > 0:
        print(f"梯度裁剪：clip_grad_norm_ = {args.grad_clip:g}")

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
                "item_vocab": args.item_vocab,
                "negative_mode": args.negative_mode,
                "negatives_per_positive": args.negatives_per_positive,
                "debias": args.debias,
            }
        )

        all_note_feats_tensor = (
            torch.as_tensor(
                encoded["all_note_features"], dtype=torch.float32, device=device
            )
            if args.negative_mode != "in_batch"
            else None
        )
        last_loss = 0.0
        for epoch in range(args.epochs):
            last_loss = _train_one_epoch(
                model,
                train_loader,
                optimizer,
                device,
                negative_mode=args.negative_mode,
                all_note_feats=all_note_feats_tensor,
                log_q=log_q_tensor,
                grad_clip=args.grad_clip,
                lr_schedule=lr_schedule,
                start_step=epoch * steps_per_epoch,
            )
            print(f"Epoch {epoch + 1}/{args.epochs} - 损失: {last_loss:.4f}")
            log_metrics({"train_loss": last_loss}, step=epoch)

        hit_rate = _hitrate_at_k(model, encoded, evaluation, device, k=10)
        slate = _slate_evaluation(model, encoded, validation_data, device, k=10)
        if not smoke_test and float(slate.get("evaluated", 0.0)) < 0.5:
            raise ValueError(
                "验证段没有可评估的正例，列表级指标无定义；"
                "请检查时间切分边界与标签口径，不要用 0 指标冒充训练结果"
            )
        metrics = {
            "train_loss": float(last_loss),
            "hit_rate_at_10": float(hit_rate),
            "ndcg_at_10": float(slate.get("ndcg@10", 0.0)),
            "recall_at_10": float(slate.get("recall@10", 0.0)),
            "slate_coverage_at_10": float(slate.get("coverage@10", 0.0)),
            "validation_rows": float(len(validation_data)),
            "validation_positive_rows": float(evaluation["total_positive_rows"]),
            "validation_known_positive_rows": float(evaluation["known_rows"]),
        }
        log_metrics({key: value for key, value in metrics.items()})

        export_indices, exported_note_to_idx, export_filtered = (
            export_note_selection(encoded, args.export_min_positives)
        )
        if export_filtered:
            print(
                f"导出候选门控：剔除 {export_filtered} 个正反馈不足 "
                f"{args.export_min_positives} 次的物品，"
                f"保留 {len(exported_note_to_idx)} 个"
            )

        # 冷物品追加在词表物品之后：词表部分的行号与顺序保持原样，已有 bundle
        # 的映射可以逐位复现；冷物品按 note_id 升序接在后面，行号连续。
        cold_values: list[str] = []
        cold_features = np.zeros((0, NOTE_FEAT_DIM), dtype=np.float32)
        vocab_export_rows = len(export_indices)
        if args.export_include_cold_items:
            cold_values, cold_features = export_cold_note_selection(
                encoded, data, min_positives=args.export_min_positives
            )
            exported_note_to_idx = {
                **exported_note_to_idx,
                **{
                    value: vocab_export_rows + offset
                    for offset, value in enumerate(cold_values)
                },
            }
            print(
                f"冷物品导出：词表物品 {vocab_export_rows} + 冷物品 "
                f"{len(cold_values)} = 总导出 {len(exported_note_to_idx)}"
            )

        user_emb_path, note_emb_path = _export_embeddings(
            model,
            encoded,
            args.output_dir,
            device,
            note_indices=export_indices,
            extra_note_features=cold_features,
            extra_seed=args.seed,
        )

        id_mapping = {
            "user_id_to_idx": encoded["user_to_idx"],
            "note_id_to_idx": exported_note_to_idx,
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

        if not args.skip_baseline_tables:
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
                    "item_vocab": args.item_vocab,
                    "min_item_exposures": args.min_item_exposures,
                    "negative_mode": args.negative_mode,
                    "negatives_per_positive": args.negatives_per_positive,
                    "debias": args.debias,
                    "logq_correction": bool(args.logq_correction),
                    "logq_alpha": args.logq_alpha,
                    "mask_same_user_positives": True,
                    "export_min_positives": args.export_min_positives,
                    "export_filtered_items": int(export_filtered),
                    "export_include_cold_items": bool(args.export_include_cold_items),
                    "cold_items_exported": int(len(cold_values)),
                    "num_exported_items": int(len(exported_note_to_idx)),
                    "lr_scheduler": args.lr_scheduler,
                    "min_lr": args.min_lr,
                    "grad_clip": args.grad_clip,
                    "total_steps": int(total_steps),
                    "position_bias": propensity_report,
                    "baseline_tables": "skipped" if args.skip_baseline_tables else "written",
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
                    "lr_scheduler": args.lr_scheduler,
                    "min_lr": args.min_lr,
                    "grad_clip": args.grad_clip,
                    "embedding_dim": args.embedding_dim,
                    "temperature": TEMPERATURE,
                    "item_vocab": args.item_vocab,
                    "min_item_exposures": args.min_item_exposures,
                    "negative_mode": args.negative_mode,
                    "negatives_per_positive": args.negatives_per_positive,
                    "debias": args.debias,
                    "logq_correction": bool(args.logq_correction),
                    "logq_alpha": args.logq_alpha,
                    "mask_same_user_positives": True,
                    "export_min_positives": args.export_min_positives,
                    "export_include_cold_items": bool(args.export_include_cold_items),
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
