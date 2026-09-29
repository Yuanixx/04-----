"""把 KuaiRec/KuaiRand 原始交互规范化到 ``behavior_event`` 的导入脚本。

behavior_event是多目标排序的核心数据源(watch_time/dwell_time/click/like/collect/comment/share)。
从 ``backend/scripts`` 运行，读取 CSV/Parquet，按固定 offset 映射 ID，把观看比例、点击、
点赞等标签转成统一事件类型和时长字段，批量写 PostgreSQL。标签语义来自各源，不能跨源
直接等同。批量提交不是全局事务，重跑是否幂等取决于表约束，失败不清理已提交批次。
"""

from __future__ import annotations

import argparse
import glob
from pathlib import Path

import pandas as pd
import psycopg2
from tqdm import tqdm

from import_common import (
    DEFAULT_DATA_DIR,
    DEFAULT_PG_DSN,
    get_pg_conn,
)

# ID 空间按数据源分片：KuaiRec 用户 1 万起、笔记 2 万起，与导入脚本约定保持一致。
# 这两个偏移与 import_kuairec.py 的 USER_OFFSET/NOTE_OFFSET 必须相同，否则行为事件会指向错误实体。
USER_OFFSET = 10000
NOTE_OFFSET = 20000
# KuaiRand 分支用独立分区，必须与 import_kuairand.py 的 USER_OFFSET/NOTE_OFFSET 一致。
# 偏移一旦与导入脚本不一致，行为事件会落入其他数据源分区，造成 ID 分区污染；
# 修改 import_* 的偏移时必须同步这里（tests/python/backend-scripts 有防回归断言）。
KUAIRAND_USER_OFFSET = 120000
KUAIRAND_NOTE_OFFSET = 130000
BATCH = 50000


def populate_behavior_event(
    source: str = "kuairec", data_dir: Path | None = None
) -> None:
    """读取指定数据源、映射规范事件并批量写入 ``behavior_event``。

    ``source`` 选择数据分支，``data_dir`` 覆盖默认目录；缺文件时警告并返回 ``None``。
    文件/schema/DB 异常传播。固定 offset 使同源 ID 可重复，但插入不保证幂等，部分提交
    不会自动回滚。
    """
    # 阶段一按源布局映射字段与标签；阶段二只落入能对应已导入用户/笔记的规范事件。
    if data_dir is None:
        data_dir = (
            DEFAULT_DATA_DIR / "KuaiRec" / "data"
            if source == "kuairec"
            else DEFAULT_DATA_DIR / "KuaiRand"
        )
    data_dir = Path(data_dir)

    print(f"[1/3] 加载{source}交互数据...")
    if source == "kuairec":
        matrix_path = data_dir / "small_matrix.csv"
        if not matrix_path.exists():
            matrix_path = data_dir / "big_matrix.csv"
        if not matrix_path.exists():
            print(f"  ⚠️ 未找到矩阵文件: {data_dir}")
            return
        mat = pd.read_csv(matrix_path)
        print(f"  交互: {len(mat):,}")
        watch = pd.to_numeric(mat.watch_ratio, errors="coerce").fillna(0)
        # watch_ratio 是观看时长占视频全长比例，按强度递进派生事件类型：
        # >=0.1 算 click，>=0.5 算 dwell，>=1.0 算 like（看满一遍）。阈值顺序不能换。
        event_type = pd.Series("view", index=mat.index)
        event_type = event_type.mask(watch >= 0.1, "click")
        event_type = event_type.mask(watch >= 0.5, "dwell")
        event_type = event_type.mask(watch >= 1.0, "like")
        # 按源视频平均时长 120 秒折算观看秒数；单条封顶 600 秒，防止脏时长撑爆热榜分数。
        watch_time = (watch * 120).clip(0, 600).astype(int)
        timestamp = pd.to_numeric(
            mat.get("timestamp", mat.get("time_ms", 0)), errors="coerce"
        ).fillna(0)

        print("[2/3] 批量写入behavior_event...")
        with get_pg_conn(DEFAULT_PG_DSN) as conn:
            cur = conn.cursor()
            rows: list[tuple] = []
            for i, (_, r) in enumerate(
                tqdm(mat.iterrows(), total=len(mat), desc="构建行为")
            ):
                uid = int(r.user_id) + USER_OFFSET
                nid = int(r.video_id) + NOTE_OFFSET
                et = event_type.iloc[i]
                wt = int(watch_time.iloc[i])
                ts_val = int(timestamp.iloc[i])
                rows.append(
                    (
                        uid,
                        nid,
                        str(et),
                        "FEED",
                        None,
                        int(r.get("position", i % 20 + 1))
                        if "position" in r
                        else i % 20 + 1,
                        wt,
                        wt,
                        None,
                        pd.Timestamp(ts_val, unit="ms")
                        if ts_val > 1e12
                        else pd.Timestamp.now(),
                    )
                )
                if len(rows) >= BATCH:
                    psycopg_batch(cur, rows)
                    rows = []
            if rows:
                psycopg_batch(cur, rows)
            print("  ✅ behavior_event写入完成")

    elif source == "kuairand":
        log_files = glob.glob(str(data_dir / "data" / "log_*.csv"))
        if not log_files:
            print(f"  ⚠️ 未找到日志文件: {data_dir}/data/log_*.csv")
            return
        dfs = [pd.read_csv(f, low_memory=False) for f in log_files]
        mat = pd.concat(dfs, ignore_index=True)
        print(f"  交互: {len(mat):,}")

        print("[2/3] 批量写入behavior_event(12种反馈)...")
        with get_pg_conn(DEFAULT_PG_DSN) as conn:
            cur = conn.cursor()
            rows: list[tuple] = []
            for i, (_, r) in enumerate(
                tqdm(mat.iterrows(), total=len(mat), desc="构建行为")
            ):
                uid = int(r.user_id) + KUAIRAND_USER_OFFSET
                nid = int(r.video_id) + KUAIRAND_NOTE_OFFSET
                is_like = int(
                    pd.to_numeric(r.get("is_like", 0), errors="coerce").fillna(0)
                )
                is_click = int(
                    pd.to_numeric(r.get("is_click", 0), errors="coerce").fillna(0)
                )
                is_comment = int(
                    pd.to_numeric(r.get("is_comment", 0), errors="coerce").fillna(0)
                )
                is_fav = int(
                    pd.to_numeric(r.get("is_favorite", 0), errors="coerce").fillna(0)
                )
                is_share = int(
                    pd.to_numeric(r.get("is_forward", 0), errors="coerce").fillna(0)
                )
                play_ms = int(
                    pd.to_numeric(r.get("play_time_ms", 0), errors="coerce").fillna(0)
                )

                et = "view"
                if is_click:
                    et = "click"
                # 播放超过 3 秒才算 dwell；短视频场景 3 秒能滤掉误触和秒退。
                if play_ms > 3000:
                    et = "dwell"
                if is_fav:
                    et = "collect"
                if is_comment:
                    et = "comment"
                if is_share:
                    et = "share"
                if is_like:
                    et = "like"

                watch_time = play_ms // 1000
                ts_ms = int(
                    pd.to_numeric(r.get("time_ms", 0), errors="coerce").fillna(0)
                )
                rows.append(
                    (
                        uid,
                        nid,
                        et,
                        str(r.get("tab", "FEED")),
                        None,
                        i % 20 + 1,
                        watch_time,
                        watch_time,
                        None,
                        pd.Timestamp(ts_ms, unit="ms")
                        if ts_ms > 0
                        else pd.Timestamp.now(),
                    )
                )
                if len(rows) >= BATCH:
                    psycopg_batch(cur, rows)
                    rows = []
            if rows:
                psycopg_batch(cur, rows)
            print("  ✅ behavior_event写入完成")

    print("[3/3] 验证写入...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        cur = conn.cursor()
        cur.execute(
            "SELECT event_type, count(*) FROM behavior_event GROUP BY event_type ORDER BY count(*) DESC"
        )
        print("  事件分布:")
        for et, cnt in cur.fetchall():
            print(f"    {et}: {cnt:,}")
        cur.execute("SELECT count(*) FROM behavior_event")
        total = cur.fetchone()[0]
    print("=" * 60)
    print(f"✅ behavior_event填充完成！总计 {total:,} 条行为事件")
    print("=" * 60)


def psycopg_batch(cur: psycopg2.extensions.cursor, rows: list[tuple]) -> int:
    """按固定页大小写入行为行。

    Args:
        cur: 已就绪的 psycopg2 游标。
        rows: 与 INSERT 模板列序一致的参数元组列表。

    Returns:
        int: 实际写入行数（execute_values 的受影响计数）。

    Raises:
        psycopg2.Error: 数据库异常原样传播；注意此前批次可能已提交，
            重跑幂等性取决于上游 SQL 的冲突策略。

    Note:
        副作用：向 PostgreSQL 提交数据页。
    """
    import psycopg2.extras

    psycopg2.extras.execute_values(
        cur,
        "INSERT INTO behavior_event(user_id,note_id,event_type,scene,request_id,position,watch_time,dwell_time,device_id,timestamp) VALUES %s ON CONFLICT DO NOTHING",
        rows,
        page_size=len(rows),
    )
    cur.connection.commit()
    return len(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="behavior_event表填充")
    parser.add_argument(
        "--source", default="kuairec", choices=["kuairec", "kuairand"], help="数据源"
    )
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    dd = Path(args.data_dir) if args.data_dir else None
    populate_behavior_event(args.source, dd)
