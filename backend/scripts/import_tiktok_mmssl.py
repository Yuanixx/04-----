"""TikTok MMSSL 镜像数据到推荐后端 schema 的导入脚本。

数据默认路径: 仓库根 datasets\\MMHCL\\tiktok\\
数据含 128 维视觉/声学/文本 embedding，但无显式 title/tag。脚本从 ``backend/scripts``
运行，读取 numpy 交互与可用特征，按固定 offset 映射用户/视频，写 PG 实体/关系和 Redis
统计；本脚本不会把多模态特征写入生产 pgvector 契约。允许 pickle 的输入必须来自可信
来源。多存储写入非事务，重跑幂等性依赖数据库约束。
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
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
USER_OFFSET = 50000
NOTE_OFFSET = 60000


def _load_train_interactions(data_dir: Path) -> np.ndarray | None:
    """按布局加载交互矩阵：优先旧版 ``train.npy``，其次 HF 官方 ``Tiktok/5-core/train.json``。

    返回 ``(user_id, item_id)`` 两列 int64 数组；两种布局都不存在时返回 ``None``。
    HF 布局的 ``image_feat/audio_feat/text_feat`` npy 只作源元数据，本脚本不写入 pgvector。
    """
    legacy = data_dir / "train.npy"
    if legacy.exists():
        train = np.load(str(legacy), allow_pickle=True)
        return train[:, :2].astype(np.int64)
    hf_json = data_dir / "Tiktok" / "5-core" / "train.json"
    if hf_json.exists():
        import json

        with open(hf_json, encoding="utf-8") as f:
            records = json.load(f)
        rows = []
        for rec in records:
            if not isinstance(rec, dict):
                continue
            uid = rec.get("user_id", rec.get("userId"))
            iid = rec.get("item_id", rec.get("itemId"))
            if uid is None or iid is None:
                continue
            rows.append((int(uid), int(iid)))
        if not rows:
            raise ValueError(f"HF train.json 无有效 user_id/item_id 记录: {hf_json}")
        return np.array(rows, dtype=np.int64)
    return None


def import_tiktok_mmssl(data_dir: Path = DEFAULT_DATA_DIR / "MMHCL" / "tiktok"):
    """加载可信 MMSSL 交互文件并导入用户、视频和交互。

    ``data_dir`` 为镜像目录；支持旧版 ``train.npy`` 与 HF 官方 ``Tiktok/5-core/train.json``
    两种布局，均缺失时提示并返回。numpy/schema/DB/Redis 异常传播，且 ``allow_pickle=True``
    对恶意文件有执行风险。固定 offset 可重复，但批次写入与 Redis 投影无整体幂等或回滚保证。
    """
    # 先从训练矩阵确定实体全集，再映射交互；预提特征仅作源元数据，不冒充在线向量。
    data_dir = Path(data_dir)
    train = _load_train_interactions(data_dir)
    if train is None:
        print(f"⚠️ 未找到训练数据: {data_dir / 'train.npy'} 或 {data_dir / 'Tiktok' / '5-core' / 'train.json'}")
        print("下载命令:")
        print("  pip install -U huggingface_hub")
        print(
            "  huggingface-cli download Xu-SII-BNU/MMHCL --repo-type dataset --local-dir datasets/MMHCL"
        )
        print(
            "  HF 仓库布局: Tiktok/5-core/train.json（交互）+ Tiktok/image_feat.npy / audio_feat.npy / text_feat.npy（多模态特征）"
        )
        return

    print("[1/5] 加载TikTok训练数据...")
    train = np.load(str(train_path), allow_pickle=True)
    print(f"  训练样本: {len(train):,}")
    uids_raw = np.unique(train[:, 0].astype(int))
    iids_raw = np.unique(train[:, 1].astype(int))
    print(f"  用户: {len(uids_raw):,}, 视频: {len(iids_raw):,}")

    user_mapper = IdMapper(USER_OFFSET)
    note_mapper = IdMapper(NOTE_OFFSET)
    for uid in uids_raw:
        user_mapper.map(int(uid))
    for iid in iids_raw:
        note_mapper.map(int(iid))

    with get_pg_conn() as conn:
        cur = conn.cursor()

        print(f"[2/5] 插入用户 {len(user_mapper):,}...")
        user_rows = [
            (
                user_mapper.map(int(u)),
                f"tiktok_user_{int(u)}",
                None,
                None,
                "tiktok_demo",
                None,
                "",
                "UNKNOWN",
                "USER",
                "ACTIVE",
            )
            for u in uids_raw
        ]
        batch_insert(
            cur,
            "INSERT INTO cc_user(id,nickname,email,phone,password,avatar_url,bio,gender,role,status) VALUES %s ON CONFLICT DO NOTHING",
            user_rows,
            desc="插入用户",
        )

        print(f"[3/5] 插入笔记(视频) {len(note_mapper):,}...")
        first_user = user_mapper.map(int(uids_raw[0]))
        note_rows = [
            (
                note_mapper.map(int(i)),
                first_user,
                f"tiktok_video_{int(i)}",
                "TikTok short video",
                "PUBLIC",
                "APPROVED",
                None,
                None,
                None,
            )
            for i in iids_raw
        ]
        batch_insert(
            cur,
            "INSERT INTO note(id,user_id,title,content,visibility,status,category_id,location_lat,location_lng) VALUES %s ON CONFLICT DO NOTHING",
            note_rows,
            desc="插入笔记",
        )

        print("[4/5] 插入隐式点赞(所有交互=正反馈)...")
        like_rows = []
        for r in tqdm(train, desc="构建点赞"):
            like_rows.append(
                (
                    user_mapper.map(int(r[0])),
                    note_mapper.map(int(r[1])),
                    pd.Timestamp.now(),
                )
            )
        batch_insert(
            cur,
            "INSERT INTO user_like(user_id,note_id,created_at) VALUES %s ON CONFLICT DO NOTHING",
            like_rows,
            desc="插入点赞",
        )

        print("[5/5] 写入Redis统计...")
        stats: dict[int, dict[str, int]] = {}
        for r in tqdm(train, desc="聚合统计"):
            new_nid = note_mapper.map(int(r[1]))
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
    print("✅ TikTok MMSSL 导入完成！")
    print(f"  用户: {len(user_mapper):,}")
    print(f"  笔记: {len(note_mapper):,}")
    print(f"  点赞: {len(like_rows):,}")
    print("  注: 多模态embedding需离线计算后写Redis rec:vector:user:*")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="TikTok MMSSL数据集导入")
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()
    data_dir = (
        Path(args.data_dir) if args.data_dir else DEFAULT_DATA_DIR / "MMHCL" / "tiktok"
    )
    import_tiktok_mmssl(data_dir)
