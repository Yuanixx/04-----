#!/usr/bin/env python3
"""MovieLens small 清洗入口：把原始三张表转换为 canonical 9 列交互格式。

脚本通过环境变量定位 raw 目录和可重建输出目录；用户/物料 ID 使用固定偏移以避免
与其他公开数据集碰撞。输出排序保持确定性，重复执行覆盖同一输出而不会累积状态；
原始文件缺失、列契约不符或 CSV 解析失败时立即抛错。本脚本只验证结构，不代表
数据质量或许可已审核。
"""

import hashlib
import os
import pandas as pd
from pathlib import Path
import json

PIPELINE_SCHEMA_VERSION = "1.0"

# 默认路径从仓库位置推导，不硬编码盘符：其他平台或换盘时脚本仍可直接运行。
REPO_ROOT = Path(__file__).resolve().parents[2]
RAW_DIR = Path(
    os.environ.get(
        "RECSYS_MOVIELENS_RAW_DIR",
        str(REPO_ROOT / "datasets" / "movielens_small" / "raw" / "ml-latest-small"),
    )
)
OUT_DIR = Path(
    os.environ.get(
        "RECSYS_MOVIELENS_CLEAN_OUT_DIR",
        str(REPO_ROOT / "ml" / "normalized" / "movielens_small"),
    )
)
OUT_DIR.mkdir(parents=True, exist_ok=True)

# ID 空间按数据源分片：MovieLens 占用 50000~59999（用户）与 51000~51999（笔记），
# 与 backend/scripts 各 import_*.py 的分区方案一致，避免跨数据集主键碰撞。
USER_OFFSET = 50000
NOTE_OFFSET = 51000

print("📥 加载ratings.csv...")
required_files = [RAW_DIR / "ratings.csv", RAW_DIR / "movies.csv", RAW_DIR / "tags.csv"]
for required in required_files:
    if not required.exists():
        raise FileNotFoundError(f"缺少 MovieLens 原始文件: {required}")
ratings = pd.read_csv(RAW_DIR / "ratings.csv")
movies = pd.read_csv(RAW_DIR / "movies.csv")
tags = pd.read_csv(RAW_DIR / "tags.csv")
print(f"ratings行数: {len(ratings):,}, movies行数: {len(movies):,}")

# ID偏移
ratings["user_id"] = ratings["userId"] + USER_OFFSET
ratings["note_id"] = ratings["movieId"] + NOTE_OFFSET
movies["note_id"] = movies["movieId"] + NOTE_OFFSET

# 时间戳本来就是秒级unix
ratings["timestamp"] = ratings["timestamp"].astype(int)
ratings["position"] = 0
ratings["dwell_time"] = 0
ratings["device_id"] = "movielens"
ratings["category_id"] = 0
# 无作者信息，用 note_id 线性同余式派生确定性假作者，同一电影永远映射同一作者。
ratings["author_id"] = (ratings["note_id"] * 23 + 17) % 1000000

# 事件按评分阈值派生：rating>=0.5 是 click（1~5 星全量点击），rating>=4 是 like，
# rating>=5 是 collect；阈值顺序不能交换，否则低分电影会被误判为强互动。
interactions = []
click = ratings[ratings["rating"] >= 0.5].copy()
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

like = ratings[ratings["rating"] >= 4.0].copy()
like["event_type"] = "like"
like["dwell_time"] = (
    60  # 喜欢的默认折算 60 秒观看，MovieLens 无真实时长，取行业常见单次观看中位值
)
interactions.append(
    like[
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

collect = ratings[ratings["rating"] >= 5.0].copy()
collect["event_type"] = "collect"
collect["dwell_time"] = 120  # 收藏默认折算 120 秒观看，收藏的投入度高于点赞
interactions.append(
    collect[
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

# dwell 时长按评分线性折算（3 分=90 秒，5 分=150 秒），并夹在 [30, 300] 秒：
# 电影非短视频，30 秒下限过滤误触，300 秒上限防止高分评分撑爆时长特征。
dwell = ratings[ratings["rating"] >= 3.0].copy()
dwell["event_type"] = "dwell"
dwell["dwell_time"] = (dwell["rating"] * 30).clip(30, 300).astype(int)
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
all_inter = all_inter.drop_duplicates(
    subset=["user_id", "note_id", "event_type", "timestamp"]
)
all_inter = all_inter.sort_values("timestamp").reset_index(drop=True)

print(f"\n✅ 清洗后交互总数: {len(all_inter):,}")
print(
    f"用户数: {all_inter.user_id.nunique():,}, 电影数: {all_inter.note_id.nunique():,}"
)
print("事件分布:")
print(all_inter.event_type.value_counts())

all_inter.to_csv(OUT_DIR / "interactions.csv", index=False, lineterminator="\n")
print(f"💾 写入: {OUT_DIR / 'interactions.csv'}")

# items.csv: 电影标题/类型作为category
items = movies[["note_id", "title", "genres"]].copy()
items["title"] = items["title"].fillna("")
items["content"] = items["genres"].fillna("")
# Python 内置 hash 会随进程随机化；这里从源文本派生稳定桶，保证重复清洗生成的 items.csv
# 字节完全一致。
items["category_id"] = items["genres"].apply(
    lambda value: (
        int.from_bytes(hashlib.sha256(str(value).encode("utf-8")).digest()[:8], "big")
        % 100
    )
)
items["author_id"] = (
    items["note_id"] * 23 + 17
) % 1000000  # 与 interactions 同源派生假作者，必须保持同一公式
items["created_at"] = all_inter.timestamp.min()
items = items[["note_id", "title", "content", "category_id", "author_id", "created_at"]]
items.to_csv(OUT_DIR / "items.csv", index=False, lineterminator="\n")
print(f"💾 写入: {OUT_DIR / 'items.csv'} ({len(items)} items)")

# users.csv
users = pd.DataFrame({"user_id": ratings["user_id"].unique()})
users["nickname"] = "ml_user_" + users["user_id"].astype(str)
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
    "dataset": "movielens_small",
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
print("\n🎉 MovieLens small清洗完成!")
