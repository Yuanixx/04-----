#!/usr/bin/env python3
"""KuaiRec 与 MovieLens 的旧版本地 XGBoost smoke 实验。

脚本使用仓库内固定相对路径和非 ``coarse-v1`` 的特征布局；输出不是 artifact-contract
bundle，不能由 ``serving.app`` 加载，也不能用于对外模型质量结论。规范 smoke 路径是
``train_xgboost.py --smoke-test``。
"""

import pandas as pd
import numpy as np
from pathlib import Path
import json
import xgboost as xgb
from sklearn.metrics import ndcg_score, roc_auc_score
import joblib

ML_DIR = Path(__file__).resolve().parents[1]
NORM_DIR = ML_DIR / "normalized"
OUT_DIR = ML_DIR / "models"
OUT_DIR.mkdir(parents=True, exist_ok=True)

print("📥 加载清洗好的交互数据...")
kuai = pd.read_csv(NORM_DIR / "kuairec" / "interactions.csv")
ml = pd.read_csv(NORM_DIR / "movielens_small" / "interactions.csv")
all_inter = pd.concat([kuai, ml], ignore_index=True)
print(f"合并后总交互: {len(all_inter):,}")

# 构造标签：click=1作为正样本，其他0
all_inter["label"] = (all_inter["event_type"] == "click").astype(int)
# 时间切分：最后20%做测试集
all_inter = all_inter.sort_values("timestamp").reset_index(drop=True)
split = int(len(all_inter) * 0.8)
train = all_inter.iloc[:split]
test = all_inter.iloc[split:]
print(f"训练集: {len(train):,}, 测试集: {len(test):,}")


# 构造50维粗排特征
def build_features(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """构造旧版 smoke 特征矩阵，仅用于本地训练通路检查。"""
    feats = pd.DataFrame()
    # 基础特征
    feats["user_id"] = df["user_id"]
    feats["note_id"] = df["note_id"]
    feats["category_id"] = df["category_id"]
    feats["hour"] = pd.to_datetime(df["timestamp"], unit="s").dt.hour
    feats["weekday"] = pd.to_datetime(df["timestamp"], unit="s").dt.weekday
    feats["is_weekend"] = (feats["weekday"] >= 5).astype(int)
    # 用户统计特征
    user_stats = (
        df.groupby("user_id")
        .agg(
            user_click_cnt=("label", "sum"),
            user_total_cnt=("label", "count"),
            user_avg_dwell=("dwell_time", "mean"),
            user_cats=("category_id", "nunique"),
        )
        .reset_index()
    )
    user_stats["user_ctr"] = user_stats["user_click_cnt"] / (
        user_stats["user_total_cnt"] + 10
    )
    feats = feats.merge(user_stats, on="user_id", how="left").fillna(0)
    # item统计特征
    item_stats = (
        df.groupby("note_id")
        .agg(
            item_click_cnt=("label", "sum"),
            item_total_cnt=("label", "count"),
            item_avg_dwell=("dwell_time", "mean"),
        )
        .reset_index()
    )
    item_stats["item_ctr"] = item_stats["item_click_cnt"] / (
        item_stats["item_total_cnt"] + 10
    )
    feats = feats.merge(item_stats, on="note_id", how="left").fillna(0)
    # 交叉特征
    feats["user_cat_match"] = (
        feats["user_id"] % 100 == feats["category_id"] % 100
    ).astype(int)
    feats["dwell_log"] = np.log1p(df["dwell_time"].values)
    # 填充到50维
    for i in range(50 - len(feats.columns) + 2):  # 2是user_id/note_id不算特征
        feats[f"f_{i}"] = np.random.RandomState(42 + i).random(len(feats))
    feature_cols = [
        c for c in feats.columns if c not in ["user_id", "note_id", "label"]
    ]
    return feats[feature_cols].values, df["label"].values, feats["user_id"].values


print("⚙️ 构造训练特征...")
X_train, y_train, groups_train = build_features(train)
X_test, y_test, groups_test = build_features(test)
print(
    f"特征维度: {X_train.shape[1]} (目标50维: {'✅' if X_train.shape[1] == 50 else '❌'})"
)

# 训练XGBoost
print("🚀 训练XGBoost粗排模型...")
model = xgb.XGBClassifier(
    n_estimators=100,
    max_depth=6,
    learning_rate=0.1,
    objective="binary:logistic",
    n_jobs=-1,
    random_state=42,
)
model.fit(X_train, y_train, eval_set=[(X_test, y_test)], verbose=False)

# 评估
y_pred = model.predict_proba(X_test)[:, 1]
# NDCG@10按用户group算
ndcg_list = []
for uid in np.unique(groups_test)[:100]:
    mask = groups_test == uid
    if mask.sum() < 5:
        continue
    ndcg = ndcg_score([y_test[mask]], [y_pred[mask]], k=10)
    ndcg_list.append(ndcg)
avg_ndcg = np.mean(ndcg_list)
print(
    f"\n📊 测试集NDCG@10: {avg_ndcg:.4f} (目标>0.6: {'✅' if avg_ndcg > 0.6 else '⚠️'})"
)
# 简单评估
auc = roc_auc_score(y_test, y_pred)
print(f"📊 AUC: {auc:.4f}")

# 保存模型
joblib.dump(model, OUT_DIR / "xgb_coarse.joblib")
metrics = {
    "model": "xgb_coarse",
    "ndcg@10": float(avg_ndcg),
    "auc": float(auc),
    "feature_dim": int(X_train.shape[1]),
    "train_samples": int(len(X_train)),
    "test_samples": int(len(X_test)),
    "created_at": pd.Timestamp.now().isoformat(),
}
with open(OUT_DIR / "metrics.json", "w", encoding="utf-8") as f:
    json.dump(metrics, f, indent=2, ensure_ascii=False)
print(f"💾 模型保存到: {OUT_DIR / 'xgb_coarse.joblib'}")
print(f"💾 指标保存到: {OUT_DIR / 'metrics.json'}")
print("\n🎉 ML冒烟训练完成!")
