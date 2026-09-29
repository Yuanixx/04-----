"""MicroLens-50K 多模态微视频到推荐后端 schema 的导入脚本。

数据默认路径: 仓库根 datasets\\MicroLens-50K\\
Phase 1 只读 CSV/预提特征与可用评论，不下载媒体。脚本从 ``backend/scripts`` 运行，按
固定 offset 映射用户/视频，写 PG 实体、交互/评论及 Redis 统计。预提特征不在此转换为
生产向量。批量写入和 Redis 无统一事务；重跑可能重复关系，失败保留已提交批次。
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
    parse_tag_list,
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 70000
NOTE_OFFSET = 80000


def import_microlens(data_dir: Path = DEFAULT_DATA_DIR / "MicroLens-50K"):
    """读取 MicroLens 交互和可用元数据并写入后端存储。

    ``data_dir`` 为根目录；缺训练文件时提示并返回 ``None``。列解析、DB/Redis 异常传播。
    固定 offset 令 ID 映射可重复，但批量插入及派生统计不保证幂等或跨存储回滚。
    """
    # 先识别列名变体和实体全集，再生成关系；媒体资产/评论本阶段不落地。
    data_dir = Path(data_dir)
    train_path = data_dir / "train.csv"
    item_info_path = data_dir / "item_info.csv"

    if not train_path.exists():
        print(f"⚠️ 未找到交互文件: {train_path}")
        print("下载命令:")
        print("  cd datasets && mkdir MicroLens-50K && cd MicroLens-50K")
        print(
            "  wget --user-agent='Mozilla/5.0' https://recsys.westlake.edu.cn/MicroLens-50k-Dataset/extracted_modality_features.zip"
        )
        return

    print("[1/6] 加载交互数据...")
    mat = pd.read_csv(train_path, sep="\t")
    print(f"  交互记录: {len(mat):,}")
    user_col = "userID" if "userID" in mat.columns else "user_id"
    item_col = "videoID" if "videoID" in mat.columns else "item_id"
    users = set(mat[user_col].astype(int).unique())
    vids = set(mat[item_col].astype(int).unique())
    print(f"  用户: {len(users):,}, 视频: {len(vids):,}")

    print("[2/6] 加载视频元数据...")
    vid2title: dict[int, str] = {}
    vid2desc: dict[int, str] = {}
    vid2tags: dict[int, list[str]] = {}
    if item_info_path.exists():
        item_info = pd.read_csv(item_info_path)
        for _, r in item_info.iterrows():
            vid = int(r.get("video_id", r.get("item_id", 0)))
            vid2title[vid] = clean_text(r.get("title", ""), 200)
            vid2desc[vid] = clean_text(r.get("description", ""))
            vid2tags[vid] = parse_tag_list(r.get("tags", ""))
    else:
        print("  ⚠️ 未找到item_info.csv，用占位title")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in sorted(users):
        user_mapper.map(uid)
    for vid in sorted(vids):
        note_mapper.map(vid)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print(f"[3/6] 插入用户 {len(user_mapper):,}...")
        user_rows = [
            (
                user_mapper.map(uid),
                f"mlens_user_{uid}",
                None,
                None,
                "mlens_demo",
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

        print(f"[4/6] 插入笔记 {len(note_mapper):,}...")
        first_user = user_mapper.map(min(users))
        note_rows = [
            (
                note_mapper.map(vid),
                first_user,
                vid2title.get(vid, f"mlens_video_{vid}"),
                vid2desc.get(vid, ""),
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

        print("  插入标签...")
        tag_rows = []
        for vid, tags in vid2tags.items():
            new_nid = note_mapper.map(vid)
            for t in tags[:5]:
                t = clean_text(t, 50)
                if t:
                    tag_rows.append((new_nid, t))
        if tag_rows:
            batch_insert(
                cur,
                "INSERT INTO note_tag(note_id,tag) VALUES %s ON CONFLICT DO NOTHING",
                tag_rows,
                desc="插入标签",
            )

        print("[5/6] 插入隐式点赞...")
        like_rows = [
            (
                user_mapper.map(int(r[user_col])),
                note_mapper.map(int(r[item_col])),
                pd.Timestamp.now(),
            )
            for _, r in tqdm(mat.iterrows(), total=len(mat), desc="构建点赞")
        ]
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        print("[6/6] 写入Redis统计...")
        stats: dict[int, dict[str, int]] = {}
        for _, r in mat.iterrows():
            new_nid = note_mapper.map(int(r[item_col]))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            s["click_count"] += 1
            s["like_count"] += 1
        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in stats.items():
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print("✅ MicroLens-50K 导入完成！")
    print(f"  用户: {len(user_mapper):,}, 视频: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}")
    print("  注: 多模态特征需离线从extracted_modality_features.zip提取后写Redis")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="MicroLens-50K数据集导入")
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    data_dir = (
        Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "MicroLens-50K"
    )
    import_microlens(data_dir)
