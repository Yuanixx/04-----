#!/usr/bin/env python3
"""KuaiRec数据清洗，转canonical 9列格式"""

import os
import pandas as pd
from pathlib import Path
import json

PIPELINE_SCHEMA_VERSION = "1.0"

# 默认路径从仓库位置推导，不硬编码盘符：其他平台或换盘时脚本仍可直接运行。
REPO_ROOT = Path(__file__).resolve().parents[2]
RAW_DIR = Path(
    os.environ.get(
        "RECSYS_KUAIREC_RAW_DIR",
        str(REPO_ROOT / "datasets" / "KuaiRec" / "raw" / "KuaiRec 2.0" / "data"),
    )
)
OUT_DIR = Path(
    os.environ.get(
        "RECSYS_KUAIREC_CLEAN_OUT_DIR",
        str(REPO_ROOT / "ml" / "normalized" / "kuairec"),
    )
)
OUT_DIR.mkdir(parents=True, exist_ok=True)

# ID偏移
USER_OFFSET = 10000
NOTE_OFFSET = 20000

print("📥 加载KuaiRec small_matrix.csv...")
required_files = [RAW_DIR / "small_matrix.csv", RAW_DIR / "item_categories.csv"]
for required in required_files:
    if not required.exists():
        raise FileNotFoundError(f"缺少 KuaiRec 原始文件: {required}")
df = pd.read_csv(RAW_DIR / "small_matrix.csv")
print(f"原始行数: {len(df):,}")
print(f"列名: {list(df.columns)}")
print(df.head())

# 映射字段: user_id/video_id/watch_ratio/timestamp，没有显式click/like列，watch_ratio>0.1算click
df = df.rename(
    columns={
        "user_id": "raw_user_id",
        "video_id": "raw_note_id",
        "timestamp": "timestamp",
    }
)
# 加ID偏移
df["user_id"] = df["raw_user_id"] + USER_OFFSET
df["note_id"] = df["raw_note_id"] + NOTE_OFFSET
# play_duration 是毫秒，转成秒；上限 3600 秒封顶，防止脏数据撑爆时长特征。
df["dwell_time"] = (df["play_duration"] / 1000).clip(0, 3600).astype(int)
# 事件派生：watch_ratio>0.1 算点击（有点停留就算曝光有效），>0.8 算 like（接近看完整条）。
# KuaiRec 无显式点赞列，这些阈值是清洗侧业务判断，改阈值会直接改变下游标签分布。
df["click"] = (df["watch_ratio"] > 0.1).astype(int)
df["like"] = (df["watch_ratio"] > 0.8).astype(int)
df["follow"] = 0
df["comment"] = 0
df["collect"] = 0
df["share"] = 0

# 加载item类目
print("📥 加载item_categories...")
cat_df = pd.read_csv(RAW_DIR / "item_categories.csv")
cat_df = cat_df.rename(columns={"video_id": "raw_note_id"})
cat_df["note_id"] = cat_df["raw_note_id"] + NOTE_OFFSET


# feat 是类目列表字符串（如 "['足球','篮球']"），schema 只支持单类目，
# 取首个作为该类目的主要类目；空列表或解析失败归入 0 缺省类目。
def parse_first_cat(s):
    """从类别文本中解析首个类别；空值返回缺省类别。"""
    try:
        import ast

        cats = ast.literal_eval(s)
        return int(cats[0]) if cats else 0
    except (ValueError, TypeError, SyntaxError):
        return 0


cat_df["category_id"] = cat_df["feat"].apply(parse_first_cat)
cat_map = dict(zip(cat_df["note_id"], cat_df["category_id"]))
df["category_id"] = df["note_id"].map(cat_map).fillna(0).astype(int)

# 没有作者信息，用 note_id 的线性同余式派生确定性假作者：同一视频永远映射到同一作者，
# 且保证作者分布近似均匀（17 与 1000000 互质）。不得改用内置 hash（进程间结果不稳定）。
df["author_id"] = (df["note_id"] * 17 + 53) % 1000000
df["position"] = 0
df["device_id"] = "kuairec"

# 生成交互记录: 每个正反馈是一行
interactions = []
# 先加点击事件
click = df[df["click"] == 1].copy()
click["event_type"] = "click"
interactions.append(
    click[
        [
            "user_id",
            "note_id",
            "event_type",
            "timestamp",
            "position",
            "dwell_time",
            "category_id",
            "author_id",
            "device_id",
        ]
    ]
)

# 其他事件
for evt in ["like", "follow", "comment", "collect", "share"]:
    sub = df[df[evt] == 1].copy()
    sub["event_type"] = evt
    # 其他事件dwell_time填0
    if evt != "dwell":
        sub["dwell_time"] = 0
    interactions.append(
        sub[
            [
                "user_id",
                "note_id",
                "event_type",
                "timestamp",
                "position",
                "dwell_time",
                "category_id",
                "author_id",
                "device_id",
            ]
        ]
    )

# dwell 事件：停留 3 秒以上才算有效观看，滤掉秒退的误触。
dwell = df[df["dwell_time"] >= 3].copy()
dwell["event_type"] = "dwell"
interactions.append(
    dwell[
        [
            "user_id",
            "note_id",
            "event_type",
            "timestamp",
            "position",
            "dwell_time",
            "category_id",
            "author_id",
            "device_id",
        ]
    ]
)

all_inter = pd.concat(interactions, ignore_index=True)
# 去重
all_inter = all_inter.drop_duplicates(
    subset=["user_id", "note_id", "event_type", "timestamp"]
)
all_inter = all_inter.sort_values("timestamp").reset_index(drop=True)
print(f"\n✅ 清洗后交互总数: {len(all_inter):,}")
print(
    f"用户数: {all_inter.user_id.nunique():,}, 笔记数: {all_inter.note_id.nunique():,}"
)
print("事件分布:")
print(all_inter.event_type.value_counts())

# 保存interactions
all_inter.to_csv(OUT_DIR / "interactions.csv", index=False, lineterminator="\n")
print(f"💾 写入: {OUT_DIR / 'interactions.csv'}")

# 生成items.csv
items = pd.DataFrame({"note_id": df["note_id"].unique()})
items["title"] = ""
items["content"] = ""
items["category_id"] = items["note_id"].map(cat_map).fillna(0).astype(int)
items["author_id"] = (items["note_id"] * 17 + 53) % 1000000
items["created_at"] = all_inter.timestamp.min()
items.to_csv(OUT_DIR / "items.csv", index=False, lineterminator="\n")
print(f"💾 写入: {OUT_DIR / 'items.csv'} ({len(items)} items)")

# 生成users.csv
users = pd.DataFrame({"user_id": df["user_id"].unique()})
users["nickname"] = "user_" + users["user_id"].astype(str)
users["register_time"] = all_inter.timestamp.min()
users.to_csv(OUT_DIR / "users.csv", index=False, lineterminator="\n")
print(f"💾 写入: {OUT_DIR / 'users.csv'} ({len(users)} users)")

# stats.json
num_user_item_pairs = int(all_inter[["user_id", "note_id"]].drop_duplicates().shape[0])
matrix_size = int(all_inter.user_id.nunique() * all_inter.note_id.nunique())
if matrix_size == 0:
    raise ValueError("清洗后没有有效用户/物品组合，无法计算密度，请检查原始数据")
density = num_user_item_pairs / matrix_size
stats = {
    "dataset": "kuairec",
    "pipeline_schema_version": PIPELINE_SCHEMA_VERSION,
    "total_interactions": len(all_inter),
    "num_users": int(all_inter.user_id.nunique()),
    "num_items": int(all_inter.note_id.nunique()),
    "num_user_item_pairs": num_user_item_pairs,
    "event_counts": all_inter.event_type.value_counts().to_dict(),
    "time_range": [int(all_inter.timestamp.min()), int(all_inter.timestamp.max())],
    "density": density,
    "sparsity": 1 - density,
}
with open(OUT_DIR / "stats.json", "w", encoding="utf-8", newline="\n") as f:
    json.dump(stats, f, indent=2, ensure_ascii=False)
print(f"💾 写入: {OUT_DIR / 'stats.json'}")
print("\n🎉 KuaiRec清洗完成!")
