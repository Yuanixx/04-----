"""Tenrec QK-video 多场景反馈到推荐后端 schema 的导入脚本。

数据默认路径: 仓库根 datasets\\Tenrec\\
从 ``backend/scripts`` 运行，读取无表头 TSV，按固定 offset 映射用户/视频，把 click、like、
share、follow、观看次数、类别和人口属性写入 PG 实体/关系并投影 Redis 统计。显式正负
反馈与场景含义保持源语义，不应由缺失值反推负例。多表批次和 Redis 无统一事务，重跑
是否幂等依赖唯一约束，失败不清理已提交批次。
"""

from __future__ import annotations

import argparse
from pathlib import Path

import pandas as pd
from tqdm import tqdm

from import_common import (
    DEFAULT_DATA_DIR,
    IdMapper,
    batch_insert,
    clean_text,
    get_pg_conn,
    get_redis_conn,
    map_gender,
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 150000
NOTE_OFFSET = 160000


def _first_row_per_user(df: pd.DataFrame) -> pd.Series:
    """返回 ``user_id -> 首次出现行`` 的索引（保持文件顺序）。

    替代循环内 ``df[df.user_id == uid].iloc[0]`` 的全表扫描（O(n²)→O(n)）；
    每个用户取文件顺序首行，与旧实现逐用户扫描的结果完全一致。
    """
    return df.drop_duplicates(subset="user_id", keep="first").set_index("user_id")


def import_tenrec(data_dir: Path = DEFAULT_DATA_DIR / "Tenrec"):
    """加载 Tenrec QK-video 文件，映射实体与多反馈并写入后端存储。

    ``data_dir`` 为根目录并兼容两个文件名；缺文件时提示并返回 ``None``。解析、列数、
    DB/Redis 异常传播。固定 offset 使 ID 可重复，插入/统计写入不保证重复执行等价。
    """
    # 先为无表头源建立显式列契约，再按反馈标签分别生成关系与统计，避免列错位。
    data_dir = Path(data_dir)
    csv_path = data_dir / "QK-video.csv"
    if not csv_path.exists():
        csv_path = data_dir / "tenrec_qk_video.csv"
    if not csv_path.exists():
        print(f"⚠️ 未找到Tenrec数据文件: {csv_path}")
        print(
            "下载: 从 https://static.qblv.qq.com/qblv/h5/algo-frontend/tenrec_dataset.html 同意许可后下载"
        )
        return

    print("[1/5] 加载QK-video...")
    df = pd.read_csv(csv_path, sep="\t", header=None, low_memory=False)
    cols = [
        "user_id",
        "item_id",
        "click",
        "like",
        "share",
        "follow",
        "video_category",
        "watching_times",
        "user_gender",
        "user_age",
    ]
    # 无表头 TSV 依赖列顺序：列数不符时显式失败，拒绝静默截断/补列导致列错位映射。
    if len(df.columns) != len(cols):
        raise ValueError(
            f"QK-video 列数契约不符：期望 {len(cols)} 列，实际 {len(df.columns)} 列"
        )
    df.columns = cols
    print(f"  交互记录: {len(df):,}")

    users = set(df.user_id.astype(int).unique())
    items = set(df.item_id.astype(int).unique())
    print(f"  用户: {len(users):,}, 视频: {len(items):,}")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in sorted(users):
        user_mapper.map(uid)
    for iid in sorted(items):
        note_mapper.map(iid)

    first_row_by_user = _first_row_per_user(df)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print(f"[2/5] 插入用户 {len(user_mapper):,}...")
        user_rows = []
        for uid in sorted(users):
            new_uid = user_mapper.map(uid)
            row_data = first_row_by_user.loc[uid]
            gender = map_gender(row_data.get("user_gender", "UNKNOWN"))
            age = clean_text(row_data.get("user_age", ""))
            bio = f"年龄:{age}" if age else ""
            user_rows.append(
                (
                    new_uid,
                    f"tenrec_user_{uid}",
                    None,
                    None,
                    "tenrec_demo",
                    None,
                    bio,
                    gender,
                    "USER",
                    "ACTIVE",
                )
            )
        batch_insert(
            cur,
            "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT DO NOTHING",
            user_rows,
            desc="插入用户",
        )

        print(f"[3/5] 插入笔记 {len(note_mapper):,}...")
        first_user = user_mapper.map(min(users))
        note_rows = [
            (
                note_mapper.map(iid),
                first_user,
                f"tenrec_video_{iid}",
                "腾讯视频",
                "PUBLIC",
                "APPROVED",
                None,
                None,
                None,
            )
            for iid in sorted(items)
        ]
        batch_insert(
            cur,
            "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT DO NOTHING",
            note_rows,
            desc="插入笔记",
        )

        print("[4/5] 插入点赞/关注...")
        liked = df[df.like == 1]
        like_rows = [
            (
                user_mapper.map(int(r.user_id)),
                note_mapper.map(int(r.item_id)),
                pd.Timestamp.now(),
            )
            for _, r in tqdm(liked.iterrows(), total=len(liked), desc="点赞")
        ]
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        followed = df[df.follow == 1]
        follow_rows = [
            (user_mapper.map(int(r.user_id)), first_user, pd.Timestamp.now())
            for _, r in followed.iterrows()
        ]
        if follow_rows:
            batch_insert(
                cur,
                "INSERT INTO follow(follower_id,followee_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                follow_rows,
                desc="插入关注",
            )

        print("[5/5] 写入Redis统计...")
        stats: dict[int, dict[str, int]] = {}
        for _, r in tqdm(df.iterrows(), total=len(df), desc="聚合统计"):
            new_nid = note_mapper.map(int(r.item_id))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            if r.click == 1:
                s["click_count"] += 1
            if r.like == 1:
                s["like_count"] += 1
            # Tenrec 源无 comment 列：share 是语义最接近的互动信号，投影到 comment_count，
            # 使 write_note_stats 的热榜权重公式（like/comment/click 三键）可复用。
            if r.share == 1:
                s["comment_count"] += 1

        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in stats.items():
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print("✅ Tenrec 导入完成！")
    print(f"  用户: {len(user_mapper):,}, 笔记: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}, 关注: {len(follow_rows):,}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Tenrec数据集导入")
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "Tenrec"
    import_tenrec(data_dir)
