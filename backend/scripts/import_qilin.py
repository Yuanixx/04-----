"""Qilin 旧版扁平 schema 导入原型。

该脚本不支持官方当前 parquet 的 ``user_idx + rec_result_details_with_idx`` 嵌套曝光，
也没有完整写入 collect/dwell/comment/share，因此默认拒绝运行，不能作为本地 Qilin
全量导入器或验收证据。可用的嵌套曝光规范化入口在 ``ml/scripts/dataset_import.py``。

许可同样不能简化成“Apache 可商用”：HF 数据 metadata 标 Apache-2.0，GitHub README
另称 project MIT 但仓库没有 LICENSE，项目来源目录将其记为 CONFLICT。脚本从
``backend/scripts`` 运行；默认在任何 DB 写入前拒绝，仅显式允许旧扁平格式时才会按固定
offset 写 PG/Redis。旧路径字段不完整、批次非事务，不能作为官方数据验收或可重复全量导入。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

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
USER_OFFSET = 90000
NOTE_OFFSET = 100000


class QilinImportUnsupportedError(RuntimeError):
    """表示输入/授权未满足旧扁平原型契约；用于在存储写入前明确失败。"""


def _resolve_author_id(author_raw: Any, user_mapper: IdMapper) -> int | None:
    """校验并解析关注行的作者 ID，返回已映射新 ID 或 None。

    对 NaN/0/未映射来源直接返回 None（由调用方过滤），绝不调用 ``map`` 为脏值
    分配虚假用户映射；int 转换失败同样返回 None，不因脏 author_id 中断导入。
    """
    if pd.isna(author_raw):
        return None
    try:
        author_old = int(author_raw)
    except (ValueError, TypeError):
        return None
    if author_old <= 0 or author_old not in user_mapper:
        return None
    return user_mapper.map(author_old)


def import_qilin(
    data_dir: Path = DEFAULT_DATA_DIR / "Qilin",
    *,
    allow_legacy_flat: bool = False,
):
    """在显式授权后运行旧扁平导入路径。

    ``data_dir`` 为 Qilin 根目录，``allow_legacy_flat`` 默认假并在 DB 前抛
    ``QilinImportUnsupportedError``；官方嵌套 schema 同样被拒绝。旧扁平文件缺失、解析、
    DB/Redis 异常传播。成功返回 ``None``；固定 offset 可重复，但多存储写入不保证幂等。
    """
    # 先做授权与 schema 门禁；只有确认旧扁平列后才允许建立连接和执行写入。
    data_dir = Path(data_dir)
    if not data_dir.exists():
        raise FileNotFoundError(f"Qilin 数据目录不存在: {data_dir}")
    if (data_dir / "raw").is_dir():
        data_dir = data_dir / "raw"
    if not allow_legacy_flat:
        raise QilinImportUnsupportedError(
            "backend/scripts/import_qilin.py 只是不完整的旧版扁平 schema 原型，默认禁止写库；"
            "官方嵌套 Qilin 请先使用 ml/scripts/dataset_import.py 规范化。"
        )

    notes_path = data_dir / "notes"
    rec_train_path = data_dir / "recommendation_train"
    search_train_path = data_dir / "search_train"

    rec_files = (
        sorted(rec_train_path.glob("*.parquet")) if rec_train_path.is_dir() else []
    )
    if not rec_files:
        raise QilinImportUnsupportedError(
            f"旧版扁平路径要求 recommendation_train/*.parquet，当前未找到: {rec_train_path}"
        )
    rec_columns = set(pd.read_parquet(rec_files[0]).columns)
    if "user_id" not in rec_columns or not ({"note_id", "item_id"} & rec_columns):
        observed = ", ".join(sorted(rec_columns))
        raise QilinImportUnsupportedError(
            "检测到的 recommendation schema 不是旧版扁平 user_id + note_id/item_id；"
            f"当前顶层列: {observed}。官方嵌套 schema 不得由此脚本写库。"
        )

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)

    if notes_path.exists():
        print("[1/4] 加载notes...")
        try:
            notes = pd.read_parquet(notes_path)
        except (OSError, ValueError):
            # 目录/文件损坏或缺失时回退到通配扫描；parquet 读取异常类型为 OSError/ValueError。
            import glob

            files = glob.glob(str(notes_path / "*.parquet"))
            if files:
                notes = pd.concat(
                    [pd.read_parquet(f) for f in files], ignore_index=True
                )
            else:
                print("  ⚠️ 未找到notes parquet，跳过")
                notes = pd.DataFrame()
        print(f"  笔记数: {len(notes):,}")

        if not notes.empty:
            cat_names = set()
            all_tags: dict[int, list[str]] = {}
            note_meta: dict[int, dict] = {}
            for _, row in tqdm(
                notes.iterrows(), total=len(notes), desc="解析笔记元数据"
            ):
                try:
                    nid = int(row.get("note_id", row.get("id", 0)))
                except (ValueError, TypeError):
                    # 脏 note_id（NaN/不可转 int）跳过该行，不写入映射。
                    continue
                if nid == 0:
                    continue
                note_mapper.map(nid)
                title = clean_text(row.get("title", row.get("desc", "")), 200)
                content = clean_text(row.get("content", row.get("desc", "")))
                category = clean_text(row.get("category", ""), 50)
                tags = parse_tag_list(row.get("tags", ""))
                cover = clean_text(row.get("cover_url", row.get("image", "")))
                if category:
                    cat_names.add(category)
                all_tags[nid] = tags[:5]
                author_id = int(row.get("user_id", row.get("author_id", 0)))
                if author_id > 0:
                    user_mapper.map(author_id)
                note_meta[nid] = {
                    "title": title,
                    "content": content,
                    "category": category,
                    "cover": cover,
                    "author_id": author_id,
                }

            with get_pg_conn() as conn:
                cur = conn.cursor()
                cat_name_id = init_categories(cur, cat_names)

                note_rows = []
                tag_rows = []
                image_rows = []
                for old_nid, meta in note_meta.items():
                    new_nid = note_mapper.map(old_nid)
                    author_old = (
                        meta["author_id"]
                        if meta["author_id"] in user_mapper
                        else user_mapper.first_mapped_old_id
                    )
                    author_new = (
                        user_mapper.map(author_old)
                        if author_old is not None
                        else USER_OFFSET
                    )
                    note_rows.append(
                        (
                            new_nid,
                            author_new,
                            meta["title"] or f"xhs_note_{old_nid}",
                            meta["content"],
                            "PUBLIC",
                            "APPROVED",
                            cat_name_id.get(meta["category"]),
                            None,
                            None,
                        )
                    )
                    for t in all_tags.get(old_nid, []):
                        t = clean_text(t, 50)
                        if t:
                            tag_rows.append((new_nid, t))
                    if meta["cover"]:
                        image_rows.append(
                            (new_nid, meta["cover"], None, None, 0, "UPLOADED")
                        )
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
                        desc="插入封面图",
                    )
                print(
                    f"  笔记导入完成: {len(note_rows)} 条笔记, {len(tag_rows)} 个标签"
                )

    if rec_train_path.exists():
        print("[2/4] 加载推荐训练集交互...")
        try:
            rec = pd.read_parquet(rec_train_path)
        except (OSError, ValueError):
            # 目录/文件损坏或缺失时回退到通配扫描；parquet 读取异常类型为 OSError/ValueError。
            import glob

            files = glob.glob(str(rec_train_path / "*.parquet"))
            rec = (
                pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)
                if files
                else pd.DataFrame()
            )
        print(f"  推荐交互: {len(rec):,}")
        for col in ["user_id"]:
            if col in rec.columns:
                for uid in rec[col].dropna().astype(int).unique():
                    user_mapper.map(uid)
        for col in ["note_id", "item_id"]:
            if col in rec.columns:
                for nid in rec[col].dropna().astype(int).unique():
                    note_mapper.map(nid)
    else:
        rec = pd.DataFrame()

    if search_train_path.exists():
        print("[3/4] 加载搜索训练集...")
        try:
            search = pd.read_parquet(search_train_path)
        except (OSError, ValueError):
            # 目录/文件损坏或缺失时回退到通配扫描；parquet 读取异常类型为 OSError/ValueError。
            import glob

            files = glob.glob(str(search_train_path / "*.parquet"))
            search = (
                pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)
                if files
                else pd.DataFrame()
            )
        print(f"  搜索交互: {len(search):,}")
        if not search.empty:
            with get_redis_conn() as r:
                pipe = r.pipeline(transaction=False)
                hot_q: dict[str, int] = {}
                for _, row in tqdm(
                    search.iterrows(), total=len(search), desc="处理搜索记录"
                ):
                    uid = int(row.get("user_id", 0))
                    q = clean_text(row.get("query", row.get("keyword", "")))
                    if uid > 0 and q:
                        new_uid = user_mapper.map(uid)
                        pipe.lpush(f"search:history:{new_uid}", q)
                        # 每用户最近 50 条搜索历史，与 backend/ts-app 的 lpush+ltrim 语义保持一致。
                        pipe.ltrim(f"search:history:{new_uid}", 0, 49)
                        hot_q[q] = hot_q.get(q, 0) + 1
                for q, cnt in hot_q.items():
                    pipe.zincrby("search:hot_queries", cnt, q)
                pipe.execute()
    else:
        search = pd.DataFrame()

    if not rec.empty:
        print("[4/4] 导入推荐交互到PG/Redis...")
        with get_pg_conn() as conn:
            cur = conn.cursor()
            user_rows = [
                (
                    user_mapper.map(uid),
                    f"xhs_user_{uid}",
                    None,
                    None,
                    "qilin_demo",
                    None,
                    "",
                    "UNKNOWN",
                    "USER",
                    "ACTIVE",
                )
                for uid in user_mapper.mapped_old_ids
            ]
            batch_insert(
                cur,
                "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT DO NOTHING",
                user_rows,
                desc="插入用户",
            )
            uid_col = "user_id"
            nid_col = "note_id" if "note_id" in rec.columns else "item_id"
            like_col = next(
                (c for c in ["like", "is_like", "click"] if c in rec.columns), None
            )
            like_rows = []
            stats: dict[int, dict[str, int]] = {}
            follow_rows = []
            for _, row in tqdm(rec.iterrows(), total=len(rec), desc="处理交互"):
                uid = int(row[uid_col])
                nid = int(row[nid_col])
                if uid not in user_mapper or nid not in note_mapper:
                    continue
                new_uid = user_mapper.map(uid)
                new_nid = note_mapper.map(nid)
                s = stats.setdefault(
                    new_nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
                )
                s["click_count"] += 1
                if like_col and int(row.get(like_col, 0)) == 1:
                    like_rows.append((new_uid, new_nid, pd.Timestamp.now()))
                    s["like_count"] += 1
                # 旧扁平契约未落 collect 事件：收藏计数已并入 like，不单独写表。
                if "follow" in rec.columns and int(row.get("follow", 0)) == 1:
                    author_new = _resolve_author_id(
                        row.get("author_id", 0), user_mapper
                    )
                    follow_rows.append((new_uid, author_new, pd.Timestamp.now()))
            batch_insert(
                cur,
                "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                like_rows,
                desc="插入点赞",
            )
            follow_rows = [r for r in follow_rows if r[1] is not None]
            if follow_rows:
                batch_insert(
                    cur,
                    "INSERT INTO follow(follower_id,followee_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                    follow_rows,
                    desc="插入关注",
                )
            with get_redis_conn() as r:
                pipe = r.pipeline(transaction=False)
                for new_nid, s in stats.items():
                    write_note_stats(r, new_nid, s, pipe=pipe)
                pipe.execute()

    print("=" * 60)
    print("⚠️ Qilin 旧版扁平导入路径执行结束；这不是官方嵌套数据验收")
    print(f"  用户: {len(user_mapper):,}")
    print(f"  笔记: {len(note_mapper):,}")
    print("=" * 60)
    return {
        "status": "legacy_flat_only",
        "users": len(user_mapper),
        "notes": len(note_mapper),
    }


def main(argv: list[str] | None = None) -> int:
    """解析旧格式显式授权，返回 0 成功、2 表示不支持；其余 argparse 异常照常退出。"""
    parser = argparse.ArgumentParser(
        description="Qilin 旧版扁平 schema 导入原型（默认拒绝写库）"
    )
    parser.add_argument(
        "--data-dir", default=None, help="数据集目录，默认 datasets\\Qilin"
    )
    parser.add_argument(
        "--allow-legacy-flat",
        action="store_true",
        help="仅对自行确认的旧版扁平 user_id+note_id/item_id 文件启用；不支持官方当前嵌套 parquet",
    )
    args = parser.parse_args(argv)
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "Qilin"
    try:
        import_qilin(data_dir, allow_legacy_flat=args.allow_legacy_flat)
    except (FileNotFoundError, QilinImportUnsupportedError) as exc:
        print(f"Qilin 导入未执行: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
