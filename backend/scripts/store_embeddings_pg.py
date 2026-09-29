"""把笔记 embedding 持久化到 PostgreSQL ``note_embedding`` 的维护脚本。

从 ``backend/scripts`` 运行，读取公开已审核 note；``source=pg`` 时以固定种子 TF-IDF/SVD
重算 128 维向量，``source=redis`` 时读取已有 Redis 表示，再写 pgvector ``VECTOR(128)``，
供 TS 在线召回使用。输出是带模型名/版本的数据库行和日志。相同输入可重跑；PG 与
Redis 没有跨存储快照，中途失败的原子性取决于数据库事务边界。
"""

from __future__ import annotations

import argparse

import numpy as np
import pandas as pd
from tqdm import tqdm

from import_common import DEFAULT_PG_DSN, get_pg_conn, get_redis_conn

DEFAULT_MODEL = "tfidf-svd"
DEFAULT_DIM = 128


def store_embeddings_pg(
    model_name: str = DEFAULT_MODEL, model_version: str = "1.0", source: str = "pg"
):
    """生成或读取笔记向量并写入 ``note_embedding``。

    ``model_name/version`` 标识版本，``source`` 选择 PG 重算或 Redis 回写；返回 ``None``。
    无笔记/文本时提前返回，依赖、连接和写入异常传播。固定种子使 PG 模式可重复，既有
    冲突行会按脚本 SQL 处理，但不会清除已失效历史行。
    """
    # 先限定在线可见笔记，再按 source 建立统一 128 维表示，最后持久化模型身份。
    print("[1/3] 加载note列表...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        notes = pd.read_sql(
            "SELECT id, title, content FROM note WHERE status='APPROVED' AND visibility='PUBLIC'",
            conn,
        )
    print(f"  笔记数: {len(notes):,}")
    if notes.empty:
        print("  ⚠️ 无笔记数据")
        return

    print(f"[2/3] {'从PG重新计算' if source == 'pg' else '从Redis读取'} embedding...")
    if source == "pg":
        from sklearn.feature_extraction.text import TfidfVectorizer
        from sklearn.decomposition import TruncatedSVD

        texts = (notes.title.fillna("") + " " + notes.content.fillna("")).str.strip()
        valid_text = texts.str.len() > 0
        valid_notes = notes.loc[valid_text]
        texts = texts.loc[valid_text]
        if len(texts) == 0:
            print("  ⚠️ 无有效文本")
            return
        tfidf = TfidfVectorizer(
            max_features=20000, ngram_range=(1, 2), sublinear_tf=True
        )
        X = tfidf.fit_transform(texts.tolist())
        latent_dim = min(DEFAULT_DIM, max(1, X.shape[1] - 1))
        svd = TruncatedSVD(n_components=latent_dim, random_state=42)
        emb = svd.fit_transform(X)
        norms = np.linalg.norm(emb, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        emb = (emb / norms).astype(np.float32)
        if emb.shape[1] < DEFAULT_DIM:
            emb = np.pad(emb, ((0, 0), (0, DEFAULT_DIM - emb.shape[1])))
        note_ids = valid_notes.id.to_numpy()
    else:
        # 已废弃：当前没有任何写入方维护 rec:vector:note:{id}（TS 在线召回使用
        # note_embedding 表 + pgvector），保留该分支仅为兼容历史数据；新环境请用
        # source=pg。运行时会打印警告，避免误以为 Redis 是活跃向量源。
        print("  ⚠️ source=redis 已废弃：rec:vector:note:* 无写入方，建议改用 source=pg")
        note_ids = []
        emb_list = []
        with get_redis_conn() as r:
            for nid in notes.id:
                key = f"rec:vector:note:{int(nid)}"
                vals = r.zrange(key, 0, -1, withscores=True)
                if vals:
                    note_ids.append(int(nid))
                    emb_list.append([float(s) for _, s in vals])
        if not emb_list:
            print("  ⚠️ Redis无note向量，回退到PG计算")
            return store_embeddings_pg(model_name, model_version, "pg")
        normalized = []
        for vector in emb_list:
            padded = (vector + [0.0] * DEFAULT_DIM)[:DEFAULT_DIM]
            normalized.append(padded)
        emb = np.array(normalized, dtype=np.float32)
        note_ids = np.array(note_ids)

    if emb.ndim != 2 or emb.shape[1] != DEFAULT_DIM:
        raise ValueError(
            f"embedding contract violation: expected (*, {DEFAULT_DIM}), got {emb.shape}"
        )
    if len(note_ids) != len(emb):
        raise ValueError(
            f"embedding contract violation: {len(note_ids)} note ids for {len(emb)} vectors"
        )

    print(f"  向量维度: {emb.shape[1]}, 笔记数: {len(note_ids)}")

    print("[3/3] 写入note_embedding表...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        cur = conn.cursor()
        try:
            # 按模型名在同一事务内替换：128D 插入失败时不能因为已提交 DELETE 而留下空模型。
            cur.execute(
                "DELETE FROM note_embedding WHERE model_name = %s", (model_name,)
            )

            BATCH = 500
            for i in tqdm(range(0, len(note_ids), BATCH), desc="写入note_embedding"):
                batch_ids = note_ids[i : i + BATCH]
                batch_emb = emb[i : i + BATCH]
                rows = []
                for j, nid in enumerate(batch_ids):
                    vec_str = "[" + ",".join(f"{v:.6f}" for v in batch_emb[j]) + "]"
                    rows.append(
                        (int(nid), model_name, model_version, vec_str, DEFAULT_DIM)
                    )
                import psycopg2.extras

                psycopg2.extras.execute_values(
                    cur,
                    "INSERT INTO note_embedding(note_id, model_name, model_version, embedding, dim) VALUES %s ON CONFLICT (note_id, model_name) DO UPDATE SET model_version=EXCLUDED.model_version, embedding=EXCLUDED.embedding, dim=EXCLUDED.dim, created_at=NOW()",
                    rows,
                    page_size=len(rows),
                )

            cur.execute(
                "SELECT count(*) FROM note_embedding WHERE model_name=%s", (model_name,)
            )
            total = cur.fetchone()[0]
            conn.commit()
        except Exception:
            conn.rollback()
            raise

    print("=" * 60)
    print("✅ note_embedding持久化完成！")
    print(f"  model: {model_name} v{model_version}")
    print(f"  记录数: {total:,}")
    print(f"  维度: {emb.shape[1]}")
    print(
        "  可用SQL: SELECT note_id FROM note_embedding ORDER BY embedding <=> '[query_vec]' LIMIT 10"
    )
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="note_embedding持久化到PG")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="模型名")
    parser.add_argument("--version", default="1.0")
    parser.add_argument(
        "--source", default="pg", choices=["pg", "redis"], help="向量来源"
    )
    args = parser.parse_args()
    store_embeddings_pg(args.model, args.version, args.source)
