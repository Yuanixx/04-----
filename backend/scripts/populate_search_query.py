"""把 KuaiSAR/Qilin 搜索日志规范化到 PostgreSQL 与 Redis 的导入脚本。

从 ``backend/scripts`` 运行，发现 CSV/Parquet，按数据源 offset 映射用户/物品，写入
``search_query`` 并同步用户历史与全局热词。查询词、点击和时间按各源 schema 映射。
PG 批次与 Redis pipeline 无跨存储事务，重跑可能重复日志或累计热度，并非严格幂等。
"""

from __future__ import annotations

import argparse
import glob
from pathlib import Path

import pandas as pd
from tqdm import tqdm

from import_common import (
    DEFAULT_DATA_DIR,
    DEFAULT_PG_DSN,
    batch_insert,
    get_pg_conn,
    get_redis_conn,
)

# ID 空间按数据源分片：KuaiSAR 用户 3 万起、Qilin 用户 9 万起，与对应导入脚本的
# USER_OFFSET 一致，避免搜索记录指向错误用户。
USER_OFFSET_KUAISAR = 30000
USER_OFFSET_QILIN = 90000
# 笔记分区同样与对应导入脚本一致：KuaiSAR 4 万起（import_kuaisar.py）、Qilin 10 万起
# （import_qilin.py）。偏移必须与导入脚本保持一致，违反会导致点击目标指向错误笔记，
# 污染 ID 分区；修改 import_* 的偏移时必须同步这里（tests/python/backend-scripts 有防回归断言）。
NOTE_OFFSET_KUAISAR = 40000
NOTE_OFFSET_QILIN = 100000
# 搜索文件上限：目录被误配置成父目录时 glob 会吞进海量无关文件，先硬性拒绝。
MAX_SEARCH_FILES = 10_000


def populate_search_query(
    source: str = "kuaisar", data_dir: Path | None = None
) -> None:
    """加载搜索日志，映射规范行并同步 PG/Redis 搜索状态。

    ``source`` 选择数据源，``data_dir`` 覆盖默认目录；缺文件时返回 ``None``。解析、连接
    和写入异常传播。固定 offset 保证 ID 映射可重复，但插入和热度累加不保证重跑等价。
    """
    # 先建立源列到 query/user/item/click/timestamp 的映射，再派生 PG 事实与 Redis 状态。
    if data_dir is None:
        data_dir = (
            DEFAULT_DATA_DIR / "KuaiSAR"
            if source == "kuaisar"
            else DEFAULT_DATA_DIR / "Qilin"
        )
    data_dir = Path(data_dir)

    if source == "kuaisar":
        src_path = data_dir / "src_inter.csv"
        if not src_path.exists():
            src_path = data_dir / "search.csv"
        if not src_path.exists():
            files = glob.glob(str(data_dir / "**" / "search*"), recursive=True)
            if files:
                src_path = Path(files[0])
            else:
                print(f"  ⚠️ 未找到搜索文件: {data_dir}")
                return
        print(f"[1/3] 加载KuaiSAR搜索日志: {src_path}")
        df = pd.read_csv(src_path, low_memory=False)
        user_offset = USER_OFFSET_KUAISAR
        query_col = "keyword"
        user_col = "user_id"
        item_col = "item_id"
        click_col = "click_cnt"
        ts_col = "search_session_timestamp"

    elif source == "qilin":
        search_dir = data_dir / "search_train"
        files = glob.glob(str(search_dir / "*.parquet"))
        if len(files) > MAX_SEARCH_FILES:
            raise ValueError(
                f"发现 {len(files)} 个搜索 parquet，超过上限 {MAX_SEARCH_FILES}，请检查数据集目录"
            )
        if not files:
            print(f"  ⚠️ 未找到搜索parquet: {search_dir}")
            return
        print(f"[1/3] 加载Qilin搜索训练集: {len(files)}个parquet")
        df = pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)
        user_offset = USER_OFFSET_QILIN
        query_col = "query"
        user_col = "user_id"
        item_col = "note_id"
        click_col = "click"
        ts_col = "request_timestamp"
    else:
        print(f"未知source: {source}")
        return

    print(f"  搜索记录: {len(df):,}")
    if df.empty:
        return

    print("[2/3] 写入search_query表 + Redis...")
    pg_rows = []
    hot_queries: dict[str, int] = {}

    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        cur = conn.cursor()
        with get_redis_conn() as r:
            pipe = r.pipeline(transaction=False)
            for _, row in tqdm(df.iterrows(), total=len(df), desc="处理搜索记录"):
                uid = int(row.get(user_col, 0))
                q = str(row.get(query_col, "")).strip()
                if uid == 0 or not q or q == "nan":
                    continue
                new_uid = uid + user_offset

                clicked = None
                click_val = row.get(click_col, 0)
                if pd.notna(click_val) and int(click_val) >= 1:
                    item_val = row.get(item_col, None)
                    if pd.notna(item_val) and item_val:
                        # 笔记 ID 沿用导入脚本分区：KuaiSAR 4 万起、Qilin 10 万起。
                        note_offset = (
                            NOTE_OFFSET_KUAISAR
                            if source == "kuaisar"
                            else NOTE_OFFSET_QILIN
                        )
                        clicked = int(item_val) + note_offset

                ts_val = row.get(ts_col, None)
                # 时间戳可能是秒或毫秒：毫秒一定是 13 位（>1e12），秒是 10 位（>1e9）；
                # 其余情况（缺失/非法）回退到当前时间，保证入库列非空。
                if pd.notna(ts_val) and float(ts_val) > 1e12:
                    ts = pd.Timestamp(float(ts_val), unit="ms")
                elif pd.notna(ts_val) and float(ts_val) > 1e9:
                    ts = pd.Timestamp(float(ts_val), unit="s")
                else:
                    ts = pd.Timestamp.now()

                session = str(row.get("search_session_id", row.get("session_idx", "")))
                pg_rows.append(
                    (
                        new_uid,
                        # 查询词与 session 截断到数据库列宽：超长脏字段会导致 INSERT 直接失败，
                        # 截断是导入侧兜底而非业务限长。
                        q[:500],
                        "SEARCH",
                        0,
                        clicked,
                        session[:64] if session else None,
                        ts,
                    )
                )

                # 每用户最近 50 条搜索历史，与 backend/ts-app 的 lpush+ltrim 语义保持一致。
                pipe.lpush(f"search:history:{new_uid}", q)
                pipe.ltrim(f"search:history:{new_uid}", 0, 49)
                hot_queries[q] = hot_queries.get(q, 0) + 1

                if len(pg_rows) >= 10000:
                    batch_insert(
                        cur,
                        "INSERT INTO search_query(user_id,query_text,query_source,result_count,clicked_note,session_id,timestamp) VALUES %s ON CONFLICT DO NOTHING",
                        pg_rows,
                        desc="批量写search_query",
                    )
                    pipe.execute()
                    pipe = r.pipeline(transaction=False)
                    pg_rows = []

            if pg_rows:
                batch_insert(
                    cur,
                    "INSERT INTO search_query(user_id,query_text,query_source,result_count,clicked_note,session_id,timestamp) VALUES %s ON CONFLICT DO NOTHING",
                    pg_rows,
                    desc="批量写search_query",
                )

            for q, cnt in hot_queries.items():
                pipe.zincrby("search:hot_queries", cnt, q)
            pipe.execute()

    print("[3/3] 验证写入...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        cur = conn.cursor()
        cur.execute("SELECT count(*) FROM search_query")
        total = cur.fetchone()[0]
    with get_redis_conn() as r:
        hot_count = r.zcard("search:hot_queries")

    print("=" * 60)
    print("✅ search_query填充完成！")
    print(f"  PG记录: {total:,}")
    print(f"  热搜词条: {hot_count:,}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="search_query表填充")
    parser.add_argument("--source", default="kuaisar", choices=["kuaisar", "qilin"])
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    dd = Path(args.data_dir) if args.data_dir else None
    populate_search_query(args.source, dd)
