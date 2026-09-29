"""KuaiSAR 旧版 rec_inter/src_inter 后端导入原型。

该文件契约不同于 ML adapter 使用的官方 ``KuaiSAR_data.csv``，且只映射部分搜索、
点击和统计字段，不能称为完整 KuaiSAR 导入器。缺目录或两个预期 CSV 都不存在时
会返回非零状态，不再把跳过所有输入显示为成功。脚本从 ``backend/scripts`` 运行，只在
旧 CSV 契约存在时按固定 offset 写 PG/Redis；该路径字段不完整且非事务，不能作为官方
KuaiSAR 验收。失败前门禁避免无输入时产生存储副作用，成功重跑仍不保证幂等。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import pandas as pd
from tqdm import tqdm

from import_common import (
    DEFAULT_DATA_DIR,
    HOT_SCORE_WEIGHTS,
    IdMapper,
    batch_insert,
    get_pg_conn,
    get_redis_conn,
)

# ID 空间按数据源分片：每个源占连续 1 万区间，避免不同数据集写入 PG 主键时互相覆盖。
# 该方案只在演示规模内成立，接入新源时必须为其分配新区间并登记到 README，不可复用。
USER_OFFSET = 30000
NOTE_OFFSET = 40000


class KuaiSARImportUnsupportedError(RuntimeError):
    """表示输入不满足旧 rec_inter/src_inter 契约，且应在存储写入前失败。"""


def import_kuaisar(
    data_dir: Path = DEFAULT_DATA_DIR / "KuaiSAR",
) -> dict[str, str | int] | None:
    """导入明确存在的旧 rec_inter/src_inter CSV 原型。

    ``data_dir`` 缺失时抛 ``FileNotFoundError``，两文件均缺失时抛专用不支持异常；解析、
    DB/Redis 异常传播。返回 ``None``。固定 offset 令 ID 映射可重复，但旧 schema 不完整，
    多表/Redis 写入无整体幂等与失败回滚。
    """
    # 先验证旧文件契约；官方 KuaiSAR_data.csv 不得被猜测映射后写库。
    data_dir = Path(data_dir)
    if not data_dir.exists():
        raise FileNotFoundError(f"KuaiSAR 数据目录不存在: {data_dir}")

    rec_path = data_dir / "rec_inter.csv"
    src_path = data_dir / "src_inter.csv"
    if not rec_path.is_file() and not src_path.is_file():
        raise KuaiSARImportUnsupportedError(
            "未找到旧版原型要求的 rec_inter.csv 或 src_inter.csv；"
            "官方 KuaiSAR_data.csv 应先走 ML adapter，不能在此静默跳过。"
        )

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)

    if src_path.exists():
        print("[1/3] 导入搜索日志...")
        search = pd.read_csv(src_path)
        print(f"  搜索记录: {len(search):,} 行")
        unique_users = search.user_id.astype(int).unique()
        unique_items = search.item_id.dropna().astype(int).unique()
        for uid in unique_users:
            user_mapper.map(uid)
        for iid in unique_items:
            note_mapper.map(iid)

        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            hot_queries: dict[str, int] = {}
            for _, row in tqdm(
                search.iterrows(), total=len(search), desc="处理搜索记录"
            ):
                uid = user_mapper.map(int(row.user_id))
                keyword = row.get("keyword", "")
                if pd.isna(keyword) or not keyword:
                    q_list = []
                else:
                    import ast

                    try:
                        q_list = [
                            str(x)
                            for x in ast.literal_eval(str(keyword))
                            if str(x).strip()
                        ]
                    except (ValueError, TypeError, SyntaxError):
                        # literal_eval 对非列表文本失败时回退为原始关键词；
                        # 与 import_common.parse_tag_list 的收窄保持一致。
                        q_list = [str(keyword)]
                q = " ".join(q_list).strip()
                if not q:
                    continue
                pipe.lpush(f"search:history:{uid}", q)
                # 每用户最近 50 条搜索历史，与 backend/ts-app 的 lpush+ltrim 语义保持一致。
                pipe.ltrim(f"search:history:{uid}", 0, 49)
                hot_queries[q] = hot_queries.get(q, 0) + 1
            for q, cnt in hot_queries.items():
                pipe.zincrby("search:hot_queries", cnt, q)
            pipe.execute()
        print(f"  搜索用户: {len(unique_users):,}, 热搜词条: {len(hot_queries):,}")
    else:
        print(f"  ⚠️ 未找到搜索日志: {src_path}，跳过搜索导入")

    if rec_path.exists():
        print("[2/3] 导入推荐交互...")
        rec = pd.read_csv(rec_path)
        print(f"  推荐交互: {len(rec):,} 行")
        unique_users = rec.user_id.astype(int).unique()
        unique_items = rec.item_id.astype(int).unique()
        for uid in unique_users:
            user_mapper.map(uid)
        for iid in unique_items:
            note_mapper.map(iid)

        with get_pg_conn() as conn:
            cur = conn.cursor()
            user_rows = [
                (
                    user_mapper.map(uid),
                    f"kuaisar_user_{uid}",
                    None,
                    None,
                    "kuaisar_demo",
                    None,
                    "",
                    "UNKNOWN",
                    "USER",
                    "ACTIVE",
                )
                for uid in sorted(set(unique_users))
            ]
            batch_insert(
                cur,
                "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT DO NOTHING",
                user_rows,
                desc="插入用户",
            )

            note_rows = [
                (
                    note_mapper.map(iid),
                    user_mapper.map(unique_users[0]),
                    f"kuaisar_item_{iid}",
                    "",
                    "PUBLIC",
                    "APPROVED",
                    None,
                    None,
                    None,
                )
                for iid in sorted(set(unique_items))
            ]
            batch_insert(
                cur,
                "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT DO NOTHING",
                note_rows,
                desc="插入笔记",
            )

            if "is_click" in rec.columns or "click_cnt" in rec.columns:
                click_col = "click_cnt" if "click_cnt" in rec.columns else "is_click"
                liked = rec[rec[click_col] >= 1]
                like_rows = []
                for _, row in tqdm(liked.iterrows(), total=len(liked), desc="构建点赞"):
                    like_rows.append(
                        (
                            user_mapper.map(int(row.user_id)),
                            note_mapper.map(int(row.item_id)),
                            pd.Timestamp.now(),
                        )
                    )
                batch_insert(
                    cur,
                    "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
                    like_rows,
                    desc="插入点赞",
                )

                stats: dict[int, dict[str, int]] = {}
                for _, row in tqdm(rec.iterrows(), total=len(rec), desc="聚合统计"):
                    nid = note_mapper.map(int(row.item_id))
                    s = stats.setdefault(
                        nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
                    )
                    s["click_count"] += 1
                for _, row in liked.iterrows():
                    nid = note_mapper.map(int(row.item_id))
                    stats.setdefault(
                        nid, {"like_count": 0, "click_count": 0, "comment_count": 0}
                    )["like_count"] += 1

                with get_redis_conn() as r:
                    pipe = r.pipeline(transaction=False)
                    for nid, s in stats.items():
                        key = f"note:{nid}:stats"
                        pipe.hset(key, mapping={k: str(v) for k, v in s.items()})
                        pipe.set(f"note:{nid}:like_count", str(s["like_count"]))
                        # 热榜分与 write_note_stats 共用 hot-score-v1.json 契约
                        # （like=1, comment=2, collect=3, share=2；click 不参与）。
                        hot_score = (
                            s.get("like_count", 0) * HOT_SCORE_WEIGHTS["like"]
                            + s.get("comment_count", 0) * HOT_SCORE_WEIGHTS["comment"]
                            + s.get("collect_count", 0) * HOT_SCORE_WEIGHTS["collect"]
                            + s.get("share_count", 0) * HOT_SCORE_WEIGHTS["share"]
                        )
                        pipe.zadd("rec:hot:last_24h", {str(nid): float(hot_score)})
                    pipe.execute()
        print("  推荐交互导入完成")
    else:
        print(f"  ⚠️ 未找到推荐日志: {rec_path}，跳过推荐导入")

    print("=" * 60)
    print("⚠️ KuaiSAR 旧版部分字段导入路径执行结束；这不是官方数据完整验收")
    print(f"  用户: {len(user_mapper):,}")
    print(f"  物品: {len(note_mapper):,}")
    print("=" * 60)
    return {
        "status": "legacy_partial_only",
        "users": len(user_mapper),
        "items": len(note_mapper),
    }


def main(argv: list[str] | None = None) -> int:
    """解析数据目录并运行旧原型；成功返回 0，不支持契约返回 2。"""
    parser = argparse.ArgumentParser(
        description="KuaiSAR 旧版 rec_inter/src_inter 部分字段导入原型"
    )
    parser.add_argument(
        "--data-dir", default=None, help="数据集目录，默认 datasets\\KuaiSAR"
    )
    args = parser.parse_args(argv)
    data_dir = Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "KuaiSAR"
    try:
        import_kuaisar(data_dir)
    except (FileNotFoundError, KuaiSARImportUnsupportedError) as exc:
        print(f"KuaiSAR 导入未执行: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
