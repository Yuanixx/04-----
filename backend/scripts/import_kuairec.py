"""KuaiRec 矩阵与元数据到推荐后端 schema 的导入脚本。

支持 small_matrix / big_matrix 两个版本。
文件默认路径: 仓库根 datasets\\KuaiRec\\data\\。从 ``backend/scripts`` 运行，读取 caption/
category、用户特征、社交关系和 small/big 交互矩阵，以固定 offset 映射用户/视频，写 PG
核心表与 Redis 统计。观看比例高于阈值被派生为点赞，该标签不等同源显式点赞。批次提交
不是全局事务；重跑依赖唯一约束，失败会保留已提交数据与 Redis 派生状态。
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
    init_categories,
    map_gender,
    parse_tag_list,
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 10000
NOTE_OFFSET = 20000
# watch_ratio 超过 2 视为强正向反馈：KuaiRec 矩阵里 watch_ratio 是观看时长占视频全长比例，
# 能完整看两遍以上才够格当 like，避免把随手滑过的高时长误判为正反馈。
LIKE_THRESHOLD = 2.0


def import_kuairec(
    matrix_name: str = "small_matrix",
    data_dir: Path = DEFAULT_DATA_DIR / "KuaiRec" / "data",
):
    """导入指定 KuaiRec 矩阵及可用元数据。

    ``matrix_name`` 选择 small/big CSV，``data_dir`` 为数据目录；关键路径缺失抛
    ``FileNotFoundError``，解析/DB/Redis 异常传播。返回 ``None``。固定 offset 与输入顺序
    使映射可重复，但多表批次和 Redis 写入无整体幂等/回滚保证。
    """
    # 按元数据、实体、关系、交互、统计分阶段；所有外部 ID 必须先经同一 mapper 映射。
    data_dir = Path(data_dir)
    if not data_dir.exists():
        raise FileNotFoundError(
            f"数据目录不存在: {data_dir}，请先下载KuaiRec并解压到该目录"
        )

    matrix_path = data_dir / f"{matrix_name}.csv"
    if not matrix_path.exists():
        raise FileNotFoundError(f"矩阵文件不存在: {matrix_path}")

    print("[1/7] 加载caption/category元数据...")
    cap_path = data_dir / "kuairec_caption_category.csv"
    cap = pd.read_csv(cap_path) if cap_path.exists() else pd.DataFrame()
    vid2cap: dict[int, str] = {}
    vid2title: dict[int, str] = {}
    vid2tags: dict[int, list[str]] = {}
    cat_names: set[str] = set()
    vid2catname: dict[int, str] = {}
    if not cap.empty:
        for _, row in cap.iterrows():
            vid = int(row.video_id)
            caption = clean_text(row.get("caption", ""))
            vid2cap[vid] = caption
            vid2title[vid] = (
                caption.split("#")[0][:200] if caption else f"kuai_video_{vid}"
            )
            tags = parse_tag_list(row.get("topic_tag", ""))
            vid2tags[vid] = tags[:5]
            cat_name = clean_text(row.get("first_level_category_name", ""))
            if cat_name:
                cat_names.add(cat_name)
                vid2catname[vid] = cat_name

    print(f"[2/7] 加载交互矩阵 {matrix_name}.csv ...")
    mat = pd.read_csv(matrix_path)
    users = set(mat.user_id.astype(int).unique())
    vids = set(mat.video_id.astype(int).unique())
    print(f"  交互记录: {len(mat):,} 行, 用户: {len(users):,}, 视频: {len(vids):,}")

    print("[3/7] 加载作者和用户特征...")
    vid2author: dict[int, int] = {}
    idf_path = data_dir / "item_daily_features.csv"
    if idf_path.exists():
        try:
            idf = pd.read_csv(idf_path, usecols=["video_id", "author_id"])
            idf = idf.drop_duplicates(subset=["video_id"])
            vid2author = dict(zip(idf.video_id.astype(int), idf.author_id.astype(int)))
            author_users = set(vid2author.values()) - users
            users.update(author_users)
        except Exception as e:
            print(f"  警告: 加载item_daily_features失败: {e}, 作者映射将为空")
            author_users = set()
    else:
        author_users = set()
        print("  提示: item_daily_features.csv不存在，作者将映射为视频ID对应用户")

    uid2gender: dict[int, str] = {}
    uid2bio: dict[int, str] = {}
    uf_path = data_dir / "user_features_raw.csv"
    if uf_path.exists():
        try:
            uf = pd.read_csv(uf_path)
            uid2gender = dict(
                zip(uf.user_id.astype(int), uf.gender.map(map_gender).fillna("UNKNOWN"))
            )
            for _, r in uf.iterrows():
                uid = int(r.user_id)
                prov = clean_text(r.get("fre_province", ""))
                city = clean_text(r.get("fre_city", ""))
                bio = f"{prov} {city}".strip()
                if bio:
                    uid2bio[uid] = bio
        except Exception as e:
            print(f"  警告: 加载user_features_raw失败: {e}")

    social_friends: dict[int, list[int]] = {}
    sn_path = data_dir / "social_network.csv"
    if sn_path.exists():
        try:
            sn = pd.read_csv(sn_path)
            for _, r in sn.iterrows():
                uid = int(r.user_id)
                friends = parse_tag_list(r.friend_list)
                social_friends[uid] = [int(f) for f in friends if str(f).isdigit()]
        except Exception as e:
            print(f"  警告: 加载social_network失败: {e}")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in sorted(users):
        user_mapper.map(uid)
    for vid in sorted(vids):
        note_mapper.map(vid)

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print("[4/7] 插入分类...")
        cat_name_id = init_categories(cur, cat_names)
        print(f"  分类总数: {len(cat_name_id)}")

        print(f"[5/7] 插入用户 {len(user_mapper):,} 人...")
        user_rows = []
        for uid in sorted(users):
            new_uid = user_mapper.map(uid)
            nickname = (
                f"kuai_author_{uid}" if uid in author_users else f"kuai_user_{uid}"
            )
            bio = uid2bio.get(uid, "快手创作者" if uid in author_users else "")
            gender = uid2gender.get(uid, "UNKNOWN")
            user_rows.append(
                (
                    new_uid,
                    nickname,
                    None,
                    None,
                    "kuairec_demo_pwd",
                    None,
                    bio,
                    gender,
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

        print(f"[6/7] 插入笔记(视频) {len(note_mapper):,} 条...")
        note_rows = []
        vid2newid: dict[int, int] = {}
        for vid in sorted(vids):
            new_nid = note_mapper.map(vid)
            vid2newid[vid] = new_nid
            author_old = vid2author.get(vid, vid % len(users) + min(users))
            author_id = (
                user_mapper.map(author_old)
                if author_old in user_mapper
                else user_mapper.map(min(users))
            )
            title = vid2title.get(vid, f"kuai_video_{vid}")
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

        print("[7/7] 插入点赞/交互/Redis统计...")
        liked = mat[mat.watch_ratio > LIKE_THRESHOLD]
        like_rows = []
        for _, row in tqdm(liked.iterrows(), total=len(liked), desc="构建点赞"):
            new_uid = user_mapper.map(int(row.user_id))
            new_nid = note_mapper.map(int(row.video_id))
            like_rows.append((new_uid, new_nid, pd.Timestamp.now()))
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        stats: dict[int, dict[str, int]] = {}
        for _, row in tqdm(mat.iterrows(), total=len(mat), desc="聚合点击统计"):
            new_nid = note_mapper.map(int(row.video_id))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            s["click_count"] += 1
        for _, r in liked.iterrows():
            new_nid = note_mapper.map(int(r.video_id))
            stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )["like_count"] += 1

        follow_rows = []
        if social_friends:
            for uid, friends in tqdm(social_friends.items(), desc="构建关注关系"):
                if uid not in user_mapper:
                    continue
                new_uid = user_mapper.map(uid)
                for f in friends:
                    if f in user_mapper:
                        follow_rows.append(
                            (new_uid, user_mapper.map(f), pd.Timestamp.now())
                        )
            batch_insert(
                cur,
                "INSERT INTO follow(follower_id,followee_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                follow_rows,
                desc="插入关注关系",
            )

        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in tqdm(stats.items(), desc="写入Redis统计"):
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print(f"✅ KuaiRec {matrix_name} 导入完成！")
    print(f"  用户: {len(user_mapper):,}")
    print(f"  笔记: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}")
    print(f"  关注: {len(follow_rows):,}")
    print(f"  标签: {len(tag_rows):,}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="KuaiRec数据集导入")
    parser.add_argument(
        "matrix",
        nargs="?",
        default="small_matrix",
        choices=["small_matrix", "big_matrix"],
        help="矩阵版本",
    )
    parser.add_argument(
        "--data-dir", default=None, help="数据集目录，默认 datasets\\KuaiRec\\data"
    )
    args = parser.parse_args()
    data_dir = (
        Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "KuaiRec" / "data"
    )
    import_kuairec(args.matrix, data_dir)
