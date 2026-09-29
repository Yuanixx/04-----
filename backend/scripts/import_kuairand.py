"""KuaiRand-Pure 多反馈序列到推荐后端 schema 的导入脚本。

数据默认路径: 仓库根 datasets\\KuaiRand
读取日志和用户/视频元数据，以固定 offset 映射 ID，将 click/like/follow/favorite/comment/
forward/long_view 与播放时长投影到用户、笔记、关系和 Redis 统计。脚本从
``backend/scripts`` 运行。各标签保留源数据语义，观看比阈值是本地派生规则；PG 分批提交
与 Redis 无统一事务，重跑是否幂等依赖表约束，部分失败不自动清理。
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
    clean_text,
    get_pg_conn,
    get_redis_conn,
    init_categories,
    parse_tag_list,
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 120000
NOTE_OFFSET = 130000
# watch_ratio 超过 2 视为强正向反馈：KuaiRand 时长字段是毫秒，比例恒小于 1，
# 这里用倍数放大阈值表达"看满两遍以上"，与 KuaiRec 的 LIKE_THRESHOLD 语义对齐。
LIKE_WATCH_RATIO = 2.0
# 日志文件上限：数据集目录被误配置成根目录时 glob 会吞进海量无关 CSV，先硬性拒绝。
MAX_LOG_FILES = 10_000


def import_kuairand(data_dir: Path = DEFAULT_DATA_DIR / "KuaiRand") -> None:
    """发现 KuaiRand 日志，映射实体/反馈并写入 PostgreSQL 与 Redis。

    ``data_dir`` 为数据集根目录；缺日志时打印下载提示并返回 ``None``。文件/schema/连接
    异常传播。文件发现和固定 offset 使同一布局映射可重复，但批量插入/统计投影不承诺
    重跑幂等，也没有跨存储回滚。
    """
    # 阶段一合并日志与元数据，阶段二按源标签生成关系，阶段三投影 Redis 派生统计。
    data_dir = Path(data_dir)
    log_pattern = str(data_dir / "data" / "log_*.csv")
    log_files = glob.glob(log_pattern)
    if len(log_files) > MAX_LOG_FILES:
        raise ValueError(
            f"发现 {len(log_files)} 个日志文件，超过上限 {MAX_LOG_FILES}，请检查数据集目录"
        )
    if not log_files:
        print(f"⚠️ 未找到KuaiRand日志文件: {log_pattern}")
        print("下载命令:")
        print("  cd datasets")
        print("  mkdir KuaiRand && cd KuaiRand")
        print("  wget https://zenodo.org/records/10439422/files/KuaiRand-Pure.tar.gz")
        print("  tar -xzvf KuaiRand-Pure.tar.gz")
        print(
            "  wget https://zenodo.org/records/18159199/files/kuairand_video_captions.csv"
        )
        return

    print(f"[1/7] 加载{len(log_files)}个日志文件...")
    dfs = []
    for fp in log_files:
        try:
            dfs.append(pd.read_csv(fp, low_memory=False))
        except (OSError, ValueError, UnicodeDecodeError) as e:
            print(f"  警告: 加载{fp}失败: {e}")
    mat = pd.concat(dfs, ignore_index=True)
    print(f"  总交互记录: {len(mat):,} 行")

    users = set(mat.user_id.astype(int).unique())
    vids = set(mat.video_id.astype(int).unique())
    print(f"  用户: {len(users):,}, 视频: {len(vids):,}")

    print("[2/7] 加载caption/category元数据...")
    cap_path = data_dir / "kuairand_video_captions.csv"
    cap = pd.read_csv(cap_path) if cap_path.exists() else pd.DataFrame()
    vid2cap: dict[int, str] = {}
    vid2title: dict[int, str] = {}
    vid2tags: dict[int, list[str]] = {}
    cat_names: set[str] = set()
    vid2catname: dict[int, str] = {}
    vid2author: dict[int, int] = {}
    if not cap.empty:
        for _, row in cap.iterrows():
            vid = int(row.video_id)
            caption = clean_text(row.get("caption", ""))
            vid2cap[vid] = caption
            vid2title[vid] = (
                caption.split("#")[0][:200] if caption else f"kuairand_video_{vid}"
            )
            tags = parse_tag_list(row.get("topic_tag", ""))
            vid2tags[vid] = tags[:5]
            cat_name = clean_text(row.get("first_level_category_name", ""))
            if cat_name:
                cat_names.add(cat_name)
                vid2catname[vid] = cat_name
            author_id = row.get("author_id", None)
            if author_id and not pd.isna(author_id):
                aid = int(author_id)
                vid2author[vid] = aid
                users.add(aid)

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in sorted(users):
        user_mapper.map(uid)
    for vid in sorted(vids):
        note_mapper.map(vid)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print("[3/7] 插入分类...")
        cat_name_id = init_categories(cur, cat_names)
        print(f"  分类总数: {len(cat_name_id)}")

        print(f"[4/7] 插入用户 {len(user_mapper):,} 人...")
        user_rows = []
        for uid in sorted(users):
            new_uid = user_mapper.map(uid)
            is_author = uid in set(vid2author.values())
            nickname = f"kuairand_author_{uid}" if is_author else f"kuairand_user_{uid}"
            bio = "快手创作者" if is_author else ""
            user_rows.append(
                (
                    new_uid,
                    nickname,
                    None,
                    None,
                    "kuairand_demo_pwd",
                    None,
                    bio,
                    "UNKNOWN",
                    "USER",
                    "ACTIVE",
                )
            )
        batch_insert(
            cur,
            "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT(id) DO NOTHING",
            user_rows,
            desc="插入用户",
        )

        print(f"[5/7] 插入笔记(视频) {len(note_mapper):,} 条...")
        note_rows = []
        vid2newid: dict[int, int] = {}
        for vid in sorted(vids):
            new_nid = note_mapper.map(vid)
            vid2newid[vid] = new_nid
            author_old = vid2author.get(vid, list(users)[0])
            author_id = (
                user_mapper.map(author_old)
                if author_old in user_mapper
                else user_mapper.map(min(users))
            )
            title = vid2title.get(vid, f"kuairand_video_{vid}")
            content = vid2cap.get(vid, "")
            cat_id = cat_name_id.get(vid2catname.get(vid, ""))
            note_rows.append(
                (
                    new_nid,
                    author_id,
                    title,
                    content,
                    "PUBLIC",
                    "APPROVED",
                    cat_id,
                    None,
                    None,
                )
            )
        batch_insert(
            cur,
            "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT(id) DO NOTHING",
            note_rows,
            desc="插入笔记",
        )

        print("  插入标签...")
        tag_rows = []
        for vid, tags in vid2tags.items():
            if vid not in vid2newid:
                continue
            new_nid = vid2newid[vid]
            for t in tags:
                t = clean_text(t, 50)
                if t:
                    tag_rows.append((new_nid, t))
        batch_insert(
            cur,
            "INSERT INTO note_tag(note_id,tag) VALUES %s ON CONFLICT DO NOTHING",
            tag_rows,
            desc="插入标签",
        )

        print("[6/7] 插入交互行为...")
        mat["play_time_ms"] = pd.to_numeric(
            mat.get("play_time_ms", 0), errors="coerce"
        ).fillna(0)
        mat["duration_ms"] = pd.to_numeric(
            mat.get("duration_ms", 0), errors="coerce"
        ).fillna(0)
        watch_ratio = mat["play_time_ms"] / mat["duration_ms"].replace(0, pd.NA)
        watch_ratio = watch_ratio.fillna(0).astype(float)
        is_like = (
            pd.to_numeric(mat.get("is_like", 0), errors="coerce").fillna(0).astype(int)
        )
        is_fav = (
            pd.to_numeric(mat.get("is_favorite", 0), errors="coerce")
            .fillna(0)
            .astype(int)
            if "is_favorite" in mat.columns
            else 0
        )
        is_comment = (
            pd.to_numeric(mat.get("is_comment", 0), errors="coerce")
            .fillna(0)
            .astype(int)
            if "is_comment" in mat.columns
            else 0
        )
        is_follow = (
            pd.to_numeric(mat.get("is_follow", 0), errors="coerce")
            .fillna(0)
            .astype(int)
            if "is_follow" in mat.columns
            else 0
        )

        like_mask = (is_like == 1) | (is_fav == 1) | (watch_ratio >= LIKE_WATCH_RATIO)
        liked = mat[like_mask]
        like_rows = []
        follow_rows = []
        for _, row in tqdm(liked.iterrows(), total=len(liked), desc="构建点赞/收藏"):
            new_uid = user_mapper.map(int(row.user_id))
            new_nid = note_mapper.map(int(row.video_id))
            like_rows.append((new_uid, new_nid, pd.Timestamp.now()))
        for _, row in tqdm(
            mat[is_follow == 1].iterrows(),
            total=max(1, is_follow.sum()),
            desc="构建关注",
        ):
            uid = int(row.user_id)
            vid = int(row.video_id)
            if vid in vid2author and vid2author[vid] in user_mapper:
                follow_rows.append(
                    (
                        user_mapper.map(uid),
                        user_mapper.map(vid2author[vid]),
                        pd.Timestamp.now(),
                    )
                )

        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞/收藏",
        )
        if follow_rows:
            batch_insert(
                cur,
                "INSERT INTO follow(follower_id,followee_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                follow_rows,
                desc="插入关注关系",
            )

        print("[7/7] 写入Redis统计...")
        stats: dict[int, dict[str, int]] = {}
        for _, row in tqdm(mat.iterrows(), total=len(mat), desc="聚合统计"):
            new_nid = note_mapper.map(int(row.video_id))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            s["click_count"] += 1
            if is_like.loc[row.name] == 1:
                s["like_count"] += 1
            if (
                is_comment.loc[row.name]
                if isinstance(is_comment, pd.Series)
                else is_comment
            ):
                s["comment_count"] += 1

        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in tqdm(stats.items(), desc="写入Redis"):
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print("✅ KuaiRand-Pure 导入完成！")
    print(f"  用户: {len(user_mapper):,}")
    print(f"  笔记: {len(note_mapper):,}")
    print(f"  点赞/收藏: {len(like_rows):,}")
    print(f"  关注: {len(follow_rows):,}")
    print(f"  标签: {len(tag_rows):,}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="KuaiRand-Pure数据集导入")
    parser.add_argument(
        "--data-dir", default=None, help="数据集目录，默认 datasets\\KuaiRand"
    )
    args = parser.parse_args()
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "KuaiRand"
    import_kuairand(data_dir)
