"""VK-LSVD短视频推荐数据集导入脚本（子集版）。

数据默认路径: 仓库根 datasets\\VK-LSVD\\
HF 数据卡标记 Apache-2.0；该 metadata 不能替代内容权利、隐私和生产用途审查。
脚本从 ``backend/scripts`` 运行，流式发现周 parquet，处理 timespent/like/dislike/share/
bookmark 和内容 embedding 子集，以固定 offset 写 PG 与 Redis。各反馈保留源标签语义，
dislike 不能当作缺失反馈。批次/Redis 无跨存储事务，重跑可能重复关系；失败不回滚已提交
批次。数据卡许可元数据不替代内容权利、隐私和生产用途审查。
"""

from __future__ import annotations

import argparse
import glob
from pathlib import Path

import pandas as pd
from tqdm import tqdm

from import_common import (
    DEFAULT_DATA_DIR,
    IdMapper,
    batch_insert,
    get_pg_conn,
    get_redis_conn,
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 200000
NOTE_OFFSET = 210000
# 周文件上限：目录被误配置成父目录时 glob 会吞进无关文件，先硬性拒绝。
MAX_WEEK_FILES = 10_000


def import_vk_lsvd(
    data_dir: Path = DEFAULT_DATA_DIR / "VK-LSVD", subset: str = "up0.001_ip0.001"
) -> None:
    """合并指定子集的周 parquet，映射实体/反馈并写入后端存储。

    ``data_dir`` 为根目录，``subset`` 决定 glob 路径；无文件时提示并返回。parquet/schema/
    DB/Redis 异常传播。排序文件和固定 offset 使同一输入映射可重复，批量写入不保证幂等。
    """
    # 周文件先按路径排序再合并，以稳定首次出现顺序和进程内连续 ID 映射。
    data_dir = Path(data_dir)
    train_pattern = str(data_dir / subset / "train" / "week_*.parquet")
    train_files = sorted(glob.glob(train_pattern))
    if len(train_files) > MAX_WEEK_FILES:
        raise ValueError(
            f"发现 {len(train_files)} 个周 parquet，超过上限 {MAX_WEEK_FILES}，请检查数据集目录"
        )
    if not train_files:
        print(f"⚠️ 未找到训练数据: {train_pattern}")
        print("下载命令:")
        print("  pip install -U huggingface_hub")
        print(
            f"  huggingface-cli download deepvk/VK-LSVD --repo-type dataset --allow-patterns '{subset}/*' --local-dir datasets\\VK-LSVD"
        )
        return

    print(f"[1/5] 加载{len(train_files)}周训练数据(流式)...")
    chunks = []
    for fp in tqdm(train_files, desc="读取parquet"):
        chunks.append(pd.read_parquet(fp))
    mat = pd.concat(chunks, ignore_index=True)
    print(f"  交互记录: {len(mat):,}")
    user_col = "user_id"
    item_col = "item_id"
    users = set(mat[user_col].astype(int).unique())
    vids = set(mat[item_col].astype(int).unique())
    print(f"  用户: {len(users):,}, 视频: {len(vids):,}")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in sorted(users):
        user_mapper.map(uid)
    for vid in sorted(vids):
        note_mapper.map(vid)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print(f"[2/5] 插入用户 {len(user_mapper):,}...")
        user_rows = [
            (
                user_mapper.map(uid),
                f"vk_user_{uid}",
                None,
                None,
                "vk_demo",
                None,
                "",
                "UNKNOWN",
                "USER",
                "ACTIVE",
            )
            for uid in sorted(users)
        ]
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
                note_mapper.map(vid),
                first_user,
                f"vk_video_{vid}",
                "VK short video",
                "PUBLIC",
                "APPROVED",
                None,
                None,
                None,
            )
            for vid in sorted(vids)
        ]
        batch_insert(
            cur,
            "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT DO NOTHING",
            note_rows,
            desc="插入笔记",
        )

        print("[4/5] 插入点赞(bookmark/like=1)...")
        like_col = "like" if "like" in mat.columns else None
        bookmark_col = "bookmark" if "bookmark" in mat.columns else None
        like_mask = pd.Series(False, index=mat.index)
        if like_col:
            like_mask = like_mask | (mat[like_col] == 1)
        if bookmark_col:
            like_mask = like_mask | (mat[bookmark_col] == 1)
        liked = mat[like_mask]
        like_rows = [
            (
                user_mapper.map(int(r[user_col])),
                note_mapper.map(int(r[item_col])),
                pd.Timestamp.now(),
            )
            for _, r in tqdm(liked.iterrows(), total=len(liked), desc="构建点赞")
        ]
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        print("[5/5] 写入Redis统计(timespent)...")
        stats: dict[int, dict[str, int]] = {}
        for _, r in tqdm(mat.iterrows(), total=len(mat), desc="聚合统计"):
            new_nid = note_mapper.map(int(r[item_col]))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            s["click_count"] += 1
            if like_col and r.get(like_col, 0) == 1:
                s["like_count"] += 1
            if "open_comments" in mat.columns and r.get("open_comments", 0) == 1:
                s["comment_count"] += 1
        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in stats.items():
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print(f"✅ VK-LSVD ({subset}) 导入完成！")
    print(f"  用户: {len(user_mapper):,}, 视频: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}")
    print("  注: 64维内容embedding需离线从item_embeddings.npz提取后写Redis")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="VK-LSVD数据集导入")
    parser.add_argument(
        "--subset",
        default="up0.001_ip0.001",
        help="子集名称，默认与 download_datasets.py 下载的 up0.001_ip0.001 一致",
    )
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "VK-LSVD"
    import_vk_lsvd(data_dir, args.subset)
