"""Amazon Reviews 2023 单类目到推荐后端 schema 的导入脚本。

数据默认路径: 仓库根 datasets\\Amazon2023\\
需先取得评论/元数据 gzip JSONL。脚本从 ``backend/scripts`` 运行，把 reviewer/product
经固定 offset/哈希映射为用户与笔记，将评分不低于 4 解释为正反馈，并写 PG 核心表及
Redis 笔记统计/热榜。批次提交和 Redis 写入无跨存储事务；重跑可能重复关系或累计状态，
失败不回滚已提交批次，使用前还需遵守数据集许可与隐私要求。
"""

from __future__ import annotations

import argparse
import gzip
import json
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
    write_note_stats,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 170000
NOTE_OFFSET = 180000
# 评分 4/5 星才记为正向反馈：Amazon 评分分布严重偏 5 星，3 星通常代表"有硬伤"。
RATING_THRESHOLD = 4


def _hash_str_to_int(s: str) -> int:
    """把字符串 MD5 前 12 位转为稳定非负整数；无 I/O，但不提供无碰撞保证。"""
    import hashlib

    return abs(int(hashlib.md5(s.encode("utf-8")).hexdigest()[:12], 16))


def import_amazon_reviews(
    data_dir: Path = DEFAULT_DATA_DIR / "Amazon2023", category: str = "All_Beauty"
):
    """导入一个 Amazon 类目的评论、商品元数据和派生正反馈。

    ``data_dir`` 包含 ``{category}.jsonl.gz`` 与可选 meta 文件，``category`` 决定文件名和
    分类。缺评论文件时提示并返回；解析/DB/Redis 异常传播。返回 ``None``；固定映射在
    同一输入下可重复，但多批次写入不保证幂等或失败回滚。
    """
    # 先关联评论与商品 schema，再映射用户/笔记；评分阈值只表达本脚本的正反馈语义。
    data_dir = Path(data_dir)
    review_file = data_dir / f"{category}.jsonl.gz"
    meta_file = data_dir / f"meta_{category}.jsonl.gz"

    if not review_file.exists():
        print(f"⚠️ 未找到评论文件: {review_file}")
        print("下载命令:")
        print("  pip install datasets")
        print(
            f"  python -c \"from datasets import load_dataset; load_dataset('McAuley-Lab/Amazon-Reviews-2023', 'raw_review_{category}', trust_remote_code=True, cache_dir=r'datasets\\Amazon2023')\""
        )
        return

    print(f"[1/6] 加载评论 {category}...")
    reviews = []
    opener = gzip.open if review_file.suffix == ".gz" else open
    with opener(review_file, "rt", encoding="utf-8") as f:
        for line in tqdm(f, desc="读取评论"):
            reviews.append(json.loads(line))
    df = pd.DataFrame(reviews)
    print(f"  评论数: {len(df):,}")

    print("[2/6] 加载商品元数据...")
    meta: dict[str, dict] = {}
    if meta_file.exists():
        with gzip.open(meta_file, "rt", encoding="utf-8") as f:
            for line in tqdm(f, desc="读取元数据"):
                m = json.loads(line)
                meta[m.get("parent_asin", "")] = m
    else:
        print(f"  ⚠️ 未找到元数据文件: {meta_file}")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid_str in df.user_id.unique():
        user_mapper.map(_hash_str_to_int(uid_str))
    for asin in df.parent_asin.unique():
        note_mapper.map(_hash_str_to_int(asin))

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print("[3/6] 插入分类...")
        cat_names = set()
        for m in meta.values():
            cats = m.get("categories", [])
            if cats and isinstance(cats, list) and cats[0]:
                cat_names.add(
                    clean_text(cats[0][0] if isinstance(cats[0], list) else cats[0], 50)
                )
        cat_name_id = init_categories(cur, cat_names)

        print(f"[4/6] 插入用户 {len(user_mapper):,}...")
        user_rows = [
            (
                user_mapper.map(_hash_str_to_int(uid)),
                f"amazon_user_{uid[:10]}",
                None,
                None,
                "amazon_demo",
                None,
                "",
                "UNKNOWN",
                "USER",
                "ACTIVE",
            )
            for uid in df.user_id.unique()
        ]
        batch_insert(
            cur,
            "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT DO NOTHING",
            user_rows,
            desc="插入用户",
        )

        print(f"[5/6] 插入笔记(商品) {len(note_mapper):,}...")
        first_user = user_mapper.map(_hash_str_to_int(df.user_id.iloc[0]))
        note_rows = []
        tag_rows = []
        image_rows = []
        for asin in df.parent_asin.unique():
            asin_hash = _hash_str_to_int(asin)
            new_nid = note_mapper.map(asin_hash)
            m = meta.get(asin, {})
            title = clean_text(m.get("title", f"amazon_product_{asin}"), 200)
            content = clean_text(m.get("description", ""))
            cats = m.get("categories", [])
            cat_id = cat_name_id.get(
                clean_text(
                    cats[0][0]
                    if cats and isinstance(cats[0], list) and cats[0]
                    else "",
                    50,
                )
            )
            note_rows.append(
                (
                    new_nid,
                    first_user,
                    title,
                    content,
                    "PUBLIC",
                    "APPROVED",
                    cat_id,
                    None,
                    None,
                )
            )
            if cats:
                for cat_path in cats[:3]:
                    if isinstance(cat_path, list):
                        for c in cat_path[1:3]:
                            c = clean_text(c, 50)
                            if c:
                                tag_rows.append((new_nid, c))
            images = m.get("images", [])
            if images and isinstance(images, list) and images[0]:
                url = (
                    images[0].get("large", images[0].get("hi_res", ""))
                    if isinstance(images[0], dict)
                    else ""
                )
                if url:
                    image_rows.append((new_nid, url, None, None, 0, "UPLOADED"))
        batch_insert(
            cur,
            "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT DO NOTHING",
            note_rows,
            desc="插入笔记",
        )
        batch_insert(
            cur,
            "INSERT INTO note_tag(note_id,tag) VALUES %s ON CONFLICT DO NOTHING",
            tag_rows,
            desc="插入标签",
        )
        if image_rows:
            batch_insert(
                cur,
                "INSERT INTO note_image(note_id,url,width,height,sort_order,status,created_at) VALUES %s",
                [
                    (nid, url, w, h, so, st, pd.Timestamp.now())
                    for nid, url, w, h, so, st in image_rows
                ],
                desc="插入图片",
            )

        print("[6/6] 插入高评分点赞+评论+Redis统计...")
        liked = df[df.rating >= RATING_THRESHOLD]
        like_rows = [
            (
                user_mapper.map(_hash_str_to_int(r.user_id)),
                note_mapper.map(_hash_str_to_int(r.parent_asin)),
                pd.Timestamp.now(),
            )
            for _, r in liked.iterrows()
        ]
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        comment_rows = []
        for _, r in tqdm(df.iterrows(), total=len(df), desc="插入评论"):
            if clean_text(r.get("text", "")):
                new_uid = user_mapper.map(_hash_str_to_int(r.user_id))
                new_nid = note_mapper.map(_hash_str_to_int(r.parent_asin))
                comment_rows.append(
                    (
                        new_nid,
                        new_uid,
                        clean_text(r.get("text", ""), 5000),
                        None,
                        None,
                        "VISIBLE",
                        pd.Timestamp.now(),
                        pd.Timestamp.now(),
                    )
                )
        batch_insert(
            cur,
            "INSERT INTO comment(note_id,user_id,content,parent_id,root_id,status,created_at,updated_at) VALUES %s",
            comment_rows,
            desc="插入评论",
        )

        stats: dict[int, dict[str, int]] = {}
        for _, r in df.iterrows():
            new_nid = note_mapper.map(_hash_str_to_int(r.parent_asin))
            s = stats.setdefault(
                new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
            )
            s["click_count"] += 1
            if r.rating >= RATING_THRESHOLD:
                s["like_count"] += 1
            s["comment_count"] += 1
        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for new_nid, s in stats.items():
                write_note_stats(r, new_nid, s, pipe=pipe)
            pipe.execute()

    print("=" * 60)
    print(f"✅ Amazon Reviews 2023 ({category}) 导入完成！")
    print(f"  用户: {len(user_mapper):,}, 商品: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}, 评论: {len(comment_rows):,}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Amazon Reviews 2023导入")
    parser.add_argument("--category", default="All_Beauty", help="商品类目")
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "Amazon2023"
    import_amazon_reviews(data_dir, args.category)
