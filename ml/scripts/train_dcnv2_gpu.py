#!/usr/bin/env python3
"""旧版独立 GPU 实验脚本，不是可部署到 Serving 的训练器。

脚本使用仓库内相对路径、one-hot ID 区块和确定性随机填充，而非 ``fine-hash-v1``；
它只写 PyTorch state dict，不包含 ``serving.app`` 要求的 ONNX/schema/artifact bundle。
注册或部署模型应使用 ``train_dcnv2.py``，本文件只用于复现早期探索实验。
"""

import pandas as pd
import numpy as np
from pathlib import Path
import json
import torch
import torch.nn as nn
import torch.optim as optim
from torch.utils.data import Dataset, DataLoader
from sklearn.metrics import roc_auc_score
from scripts.mlflow_tracker import (
    end_run,
    log_metrics,
    log_model,
    log_params,
    start_run,
)

ML_DIR = Path(__file__).resolve().parents[1]
NORM_DIR = ML_DIR / "normalized"
OUT_DIR = ML_DIR / "models"
OUT_DIR.mkdir(parents=True, exist_ok=True)

device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
print(f"🚀 使用设备: {device}")

# legacy 目标名；首项是 ``click``，不是 canonical 契约中的 ``ctr``。
TARGETS = ["click", "like", "collect", "dwell", "comment", "share"]
TARGET_WEIGHTS = torch.tensor([0.2, 0.2, 0.3, 0.1, 0.15, 0.05], dtype=torch.float32).to(
    device
)


class RecDataset(Dataset):
    """包装 500 维输入与六目标标签，按样本索引返回张量。"""

    def __init__(self, X: np.ndarray, y_list: list[np.ndarray]):
        """把 NumPy 特征和六个标签数组复制为 float32 张量并保留任务顺序。

        Args:
            X: (N, 500) 特征矩阵。
            y_list: 六个 (N,) 标签数组，顺序与 EVENT_LABELS 一致。

        Note:
            副作用：数据复制进显存/内存张量；任务顺序是六输出契约的一部分，
            不得重排。
        """
        self.X = torch.tensor(X, dtype=torch.float32)
        self.y_list = [torch.tensor(y, dtype=torch.float32) for y in y_list]

    def __len__(self) -> int:
        """返回样本数；各标签数组由调用方负责与特征首维对齐。"""
        return len(self.X)

    def __getitem__(self, idx: int) -> tuple[torch.Tensor, list[torch.Tensor]]:
        """返回一条 500D 特征及按 ``TARGETS`` 排列的六个标量标签。"""
        return self.X[idx], [y[idx] for y in self.y_list]


class CrossNetworkV2(nn.Module):
    """DCN-V2 交叉层堆栈，输入输出形状均为 batch_size × input_dim。"""

    def __init__(self, input_dim: int, num_layers: int = 3):
        """创建 ``num_layers`` 个无偏置线性投影和独立可训练偏置向量。

        Args:
            input_dim: 输入特征维度（500）。
            num_layers: 投影层数，默认 3。

        Note:
            无偏置线性层 + 独立 bias 的写法是为了让 ONNX 导出保持
            "矩阵乘 + 加偏置"的显式图结构，便于 serving 侧校验。
        """
        super().__init__()
        self.num_layers = num_layers
        self.W = nn.ModuleList(
            [nn.Linear(input_dim, input_dim, bias=False) for _ in range(num_layers)]
        )
        self.b = nn.ParameterList(
            [nn.Parameter(torch.zeros(input_dim)) for _ in range(num_layers)]
        )

    def forward(self, x0: torch.Tensor) -> torch.Tensor:
        """逐层应用显式特征交叉，保持输入输出形状为 ``[batch, input_dim]``。"""
        xl = x0
        for i in range(self.num_layers):
            xl = x0 * self.W[i](xl) + self.b[i] + xl
        return xl


class DCNV2(nn.Module):
    """共享交叉/深层骨干加六个二分类任务头的实验模型。"""

    def __init__(
        self,
        input_dim: int = 500,
        hidden_dims: tuple[int, ...] = (256, 128),
        num_tasks: int = 6,
    ):
        """构建交叉塔、共享 MLP 与 ``num_tasks`` 个 sigmoid 二分类头。

        这是历史 GPU 实验模型，不加载线上 fine-hash-v1 schema；默认维度仅与其数值宽度相同。
        """
        super().__init__()
        self.cross = CrossNetworkV2(input_dim, num_layers=3)
        layers = []
        prev = input_dim
        for d in hidden_dims:
            layers.append(nn.Linear(prev, d))
            layers.append(nn.ReLU())
            layers.append(nn.BatchNorm1d(d))
            layers.append(nn.Dropout(0.2))
            prev = d
        self.deep = nn.Sequential(*layers)
        self.towers = nn.ModuleList(
            [nn.Linear(prev + input_dim, 1) for _ in range(num_tasks)]
        )
        self.sigmoid = nn.Sigmoid()

    def forward(self, x: torch.Tensor) -> list[torch.Tensor]:
        """拼接交叉/深层表示并返回六个 ``[batch]`` 概率张量列表。"""
        cross_out = self.cross(x)
        deep_out = self.deep(x)
        combined = torch.cat([cross_out, deep_out], dim=1)
        outputs = []
        for tower in self.towers:
            outputs.append(self.sigmoid(tower(combined)).squeeze(-1))
        return outputs


def build_500dim_features(
    df: pd.DataFrame,
) -> tuple[np.ndarray, list[np.ndarray]]:
    """构造实验性 500 维特征；该布局不满足线上 fine-hash-v1 契约。"""
    df = df.reset_index(drop=True).copy()
    feats = []
    # 1. 基础统计特征 ~50维
    base = pd.DataFrame()
    base["hour"] = pd.to_datetime(df["timestamp"], unit="s").dt.hour / 24.0
    base["weekday"] = pd.to_datetime(df["timestamp"], unit="s").dt.weekday / 6.0
    base["is_weekend"] = (
        pd.to_datetime(df["timestamp"], unit="s").dt.weekday >= 5
    ).astype(float)
    base["dwell_norm"] = np.log1p(df["dwell_time"]) / np.log(3601)
    base["user_id"] = df["user_id"]
    base["note_id"] = df["note_id"]
    base["category_id"] = df["category_id"]
    # 用户统计
    user_stats = (
        df.groupby("user_id")
        .agg(
            uc=("label", "sum"),
            ut=("label", "count"),
            ud=("dwell_time", "mean"),
            ucat=("category_id", "nunique"),
        )
        .reset_index()
    )
    user_stats["uctr"] = user_stats["uc"] / (user_stats["ut"] + 10)
    base = base.merge(
        user_stats.drop(columns=["user_id"]),
        left_on="user_id",
        right_index=True,
        how="left",
    ).fillna(0)
    # item统计
    item_stats = (
        df.groupby("note_id")
        .agg(ic=("label", "sum"), it=("label", "count"), id=("dwell_time", "mean"))
        .reset_index()
    )
    item_stats["ictr"] = item_stats["ic"] / (item_stats["it"] + 10)
    base = base.merge(
        item_stats.drop(columns=["note_id"]),
        left_on="note_id",
        right_index=True,
        how="left",
    ).fillna(0)
    # 类目统计
    cat_stats = (
        df.groupby("category_id")
        .agg(cc=("label", "sum"), ct=("label", "count"))
        .reset_index()
    )
    cat_stats["cctr"] = cat_stats["cc"] / (cat_stats["ct"] + 10)
    base = base.merge(
        cat_stats.drop(columns=["category_id"]),
        left_on="category_id",
        right_index=True,
        how="left",
    ).fillna(0)
    # 去掉ID列加特征
    base_feat = base.drop(columns=["user_id", "note_id", "category_id"]).values.astype(
        np.float32
    )
    feats.append(base_feat)

    # 2. ID哈希特征 ~450维
    def hash_col(col: pd.Series, dim: int) -> np.ndarray:
        """按整数 ID 取模生成 one-hot 块。

        Args:
            col: 整数型 ID 列。
            dim: one-hot 块宽度。

        Returns:
            np.ndarray: (N, dim) 的 float32 one-hot 矩阵。

        Note:
            取模哈希碰撞可重复但不具备语义隔离保证——这是离线 smoke 的
            已知简化，生产特征由 TS 侧 cross_hash 契约负责。
        """
        return np.eye(dim)[(col.values.astype(np.int64) % dim).astype(np.int32)].astype(
            np.float32
        )

    feats.append(hash_col(df["user_id"], 150))
    feats.append(hash_col(df["note_id"], 200))
    feats.append(hash_col(df["category_id"], 100))
    # one-hot 区块并不保证每种输入 schema 恰好达到 500D。
    X = np.concatenate(feats, axis=1)
    # 确定性随机填充没有特征语义，只用于实验维度对齐，绝不能当作线上特征。
    rs = np.random.RandomState(42)
    pad = rs.random((X.shape[0], max(0, 500 - X.shape[1]))).astype(np.float32)
    if X.shape[1] < 500:
        X = np.concatenate([X, pad], axis=1)
    X = X[:, :500]
    # 构造6个标签
    y_list = []
    y_list.append((df["event_type"] == "click").astype(np.float32).values)
    y_list.append((df["event_type"] == "like").astype(np.float32).values)
    y_list.append((df["event_type"] == "collect").astype(np.float32).values)
    y_list.append((df["event_type"] == "dwell").astype(np.float32).values)
    y_list.append((df["event_type"] == "comment").astype(np.float32).values)
    y_list.append((df["event_type"] == "share").astype(np.float32).values)
    return X, y_list


if __name__ == "__main__":
    run = start_run("dcnv2_fine", "gpu-v1")

    print("📥 加载数据...")
    kuai = pd.read_csv(NORM_DIR / "kuairec" / "interactions.csv")
    ml = pd.read_csv(NORM_DIR / "movielens_small" / "interactions.csv")
    all_inter = pd.concat([kuai, ml], ignore_index=True)
    all_inter["label"] = (all_inter["event_type"] == "click").astype(int)
    all_inter = all_inter.sort_values("timestamp").reset_index(drop=True)
    # 百万行是 GPU smoke 训练上限：超过则先降采样，保证单卡 5 轮内收敛；
    # random_state 固定保证每次采样行集一致，特征与指标可复现。
    all_inter = all_inter.sample(
        n=min(1_000_000, len(all_inter)), random_state=42
    ).reset_index(drop=True)
    split = int(len(all_inter) * 0.8)
    train_df = all_inter.iloc[:split]
    test_df = all_inter.iloc[split:]
    print(f"训练集: {len(train_df):,}, 测试集: {len(test_df):,}")

    if run:
        log_params(
            {
                "model_type": "dcnv2",
                "input_dim": 500,
                "num_tasks": 6,
                "targets": ",".join(TARGETS),
                "hidden_dims": "256,128",
                "cross_layers": 3,
                "batch_size": 8192,
                "lr": 1e-3,
                "epochs": 5,
                "device": str(device),
                "train_rows": len(train_df),
                "test_rows": len(test_df),
            }
        )

    print("⚙️ 构造500维特征...")
    X_train, y_train = build_500dim_features(train_df)
    X_test, y_test = build_500dim_features(test_df)
    print(
        f"特征维度: {X_train.shape[1]} (目标500: {'✅' if X_train.shape[1] == 500 else '❌'})"
    )

    train_ds = RecDataset(X_train, y_train)
    test_ds = RecDataset(X_test, y_test)
    train_loader = DataLoader(train_ds, batch_size=8192, shuffle=True, num_workers=0)
    test_loader = DataLoader(test_ds, batch_size=8192, shuffle=False, num_workers=0)

    print("🧠 初始化DCN-V2模型...")
    model = DCNV2(input_dim=500).to(device)
    optimizer = optim.Adam(model.parameters(), lr=1e-3)
    bce = nn.BCELoss()

    print("🚀 开始GPU训练，5轮...")
    for epoch in range(5):
        model.train()
        total_loss = 0
        for batch_X, batch_ys in train_loader:
            batch_X = batch_X.to(device)
            batch_ys = [y.to(device) for y in batch_ys]
            optimizer.zero_grad()
            outputs = model(batch_X)
            loss = 0
            for i, (o, y) in enumerate(zip(outputs, batch_ys)):
                loss += TARGET_WEIGHTS[i] * bce(o, y)
            loss.backward()
            optimizer.step()
            total_loss += loss.item() * len(batch_X)
        model.eval()
        preds = [[] for _ in range(6)]
        trues = [[] for _ in range(6)]
        with torch.no_grad():
            for batch_X, batch_ys in test_loader:
                batch_X = batch_X.to(device)
                outputs = model(batch_X)
                for i in range(6):
                    preds[i].extend(outputs[i].cpu().numpy())
                    trues[i].extend(batch_ys[i].numpy())
        aucs = []
        for i, t in enumerate(TARGETS):
            try:
                auc = roc_auc_score(trues[i], preds[i])
            except ValueError:
                auc = 0.5
            aucs.append(auc)
        avg_auc = np.mean(aucs)
        train_loss = total_loss / len(train_ds)
        print(
            f"Epoch {epoch + 1}/5, 训练Loss: {train_loss:.4f}, 平均AUC: {avg_auc:.4f}, "
            f"CTR: {aucs[0]:.4f} LIKE: {aucs[1]:.4f} COLLECT: {aucs[2]:.4f}"
        )

        if run:
            log_metrics(
                {
                    f"epoch_{epoch + 1}_train_loss": train_loss,
                    f"epoch_{epoch + 1}_avg_auc": avg_auc,
                    f"epoch_{epoch + 1}_ctr_auc": aucs[0],
                    f"epoch_{epoch + 1}_like_auc": aucs[1],
                    f"epoch_{epoch + 1}_collect_auc": aucs[2],
                }
            )

    torch.save(model.state_dict(), OUT_DIR / "dcnv2_fine.pt")
    config = {
        "model": "dcnv2_fine",
        "input_dim": 500,
        "targets": TARGETS,
        "target_weights": TARGET_WEIGHTS.cpu().numpy().tolist(),
        "avg_auc": float(avg_auc),
        "aucs": {t: float(a) for t, a in zip(TARGETS, aucs)},
        "device": str(device),
        "created_at": pd.Timestamp.now().isoformat(),
    }
    with open(OUT_DIR / "dcnv2_config.json", "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2, ensure_ascii=False)
    print(f"\n💾 模型保存到: {OUT_DIR / 'dcnv2_fine.pt'}")
    print(f"💾 配置保存到: {OUT_DIR / 'dcnv2_config.json'}")

    if run:
        log_model(
            model=model,
            model_name="dcnv2_fine",
            model_dir=OUT_DIR,
            metrics={
                "final_avg_auc": float(avg_auc),
                "final_ctr_auc": float(aucs[0]),
                "final_like_auc": float(aucs[1]),
                "final_collect_auc": float(aucs[2]),
            },
        )
        end_run()

    print("🎉 DCN-V2 GPU精排训练完成!")
