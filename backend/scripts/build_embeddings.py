"""用于 Redis 用户向量诊断的旧版本地 TF-IDF 构建脚本。

脚本从 ``backend/scripts`` 运行，读取 PostgreSQL 中公开已审核的笔记、标签和点赞，
经 TF-IDF 与固定随机种子的 SVD 生成单位向量，再平均用户点赞笔记并把维度坐标写入
``rec:vector:user:{uid}`` ZSet。它不实现 BGE/M3E，也不写生产 VectorRecall 使用的
pgvector 表。目标用户键会被覆盖；中途失败可重跑，但可能暂时保留新旧键混合状态。
"""

from __future__ import annotations

import argparse
import numpy as np
import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.decomposition import TruncatedSVD
from tqdm import tqdm

from import_common import DEFAULT_PG_DSN, get_pg_conn, get_redis_conn

EMBEDDING_DIM = 128
TOP_K_USER_VECTOR = 200


def fetch_notes(dsn: str = DEFAULT_PG_DSN) -> pd.DataFrame:
    """读取公开已审核笔记并拼接标题、正文与标签为非空 ``text`` 列。

    ``dsn`` 指定 PostgreSQL；返回含 ``id/title/content/tags/text`` 的 DataFrame。
    仅执行查询，数据库/schema 异常传播；相同数据库快照下结果可重复。
    """
    with get_pg_conn(dsn) as conn:
        sql = """
            SELECT n.id, n.title, n.content, array_agg(nt.tag) FILTER (WHERE nt.tag IS NOT NULL) AS tags
            FROM note n
            LEFT JOIN note_tag nt ON n.id = nt.note_id
            WHERE n.status = 'APPROVED' AND n.visibility = 'PUBLIC'
            GROUP BY n.id
        """
        df = pd.read_sql(sql, conn)
    df["text"] = (
        df["title"].fillna("")
        + " "
        + df["content"].fillna("")
        + " "
        + df["tags"].apply(lambda x: " ".join(x) if isinstance(x, list) else "")
    )
    df["text"] = df["text"].str.strip()
    df = df[df["text"].str.len() > 0].reset_index(drop=True)
    return df


def fetch_user_likes(dsn: str = DEFAULT_PG_DSN) -> dict[int, list[int]]:
    """读取点赞并返回 ``user_id -> note_id 列表``；仅查询且异常原样传播。"""
    with get_pg_conn(dsn) as conn:
        df = pd.read_sql("SELECT user_id, note_id FROM user_like", conn)
    user_likes: dict[int, list[int]] = {}
    for uid, nid in zip(df.user_id, df.note_id):
        user_likes.setdefault(int(uid), []).append(int(nid))
    return user_likes


def build_tfidf_embeddings(texts: list[str], dim: int = EMBEDDING_DIM) -> np.ndarray:
    """用 TF-IDF 和固定种子 SVD 返回 ``(len(texts), dim)`` 单位向量矩阵。

    特征不足时补零；空语料、无词汇或非法维度由 sklearn/numpy 抛错。无外部副作用，
    相同文本顺序和依赖版本下结果确定。
    """
    tfidf = TfidfVectorizer(max_features=50000, ngram_range=(1, 2), sublinear_tf=True)
    X = tfidf.fit_transform(texts)
    if X.shape[1] > dim:
        svd = TruncatedSVD(n_components=dim, random_state=42)
        emb = svd.fit_transform(X)
    else:
        emb = X.toarray()
        if emb.shape[1] < dim:
            emb = np.pad(emb, ((0, 0), (0, dim - emb.shape[1])))
    norms = np.linalg.norm(emb, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return emb / norms


def build_embeddings(
    model_type: str = "tfidf", dim: int = EMBEDDING_DIM, dsn: str = DEFAULT_PG_DSN
):
    """执行笔记训练、用户点赞聚合和 Redis ZSet 覆盖写入。

    ``model_type`` 当前仅支持 ``tfidf``，``dim`` 为维度，``dsn`` 为读取库。无笔记时
    返回 ``None``，未知模型抛 ``NotImplementedError``，DB/Redis 异常传播。重复运行会
    覆盖处理到的用户键，但不会清除本次已无点赞的历史用户键。
    """
    # 阶段一：按生产可见性过滤笔记，建立 note_id 到向量矩阵行的映射。
    print("[1/4] 加载note数据...")
    notes = fetch_notes(dsn)
    print(f"  共 {len(notes)} 条有效笔记")
    if len(notes) == 0:
        print("  没有可向量化的笔记，请先运行import_kuairec或其他导入脚本")
        return

    print(f"[2/4] 训练 {model_type} embedding 模型 (dim={dim})...")
    if model_type == "tfidf":
        embeddings = build_tfidf_embeddings(notes["text"].tolist(), dim=dim)
    else:
        raise NotImplementedError(
            f"暂不支持model_type={model_type}，后续可接入BGE/M3E等中文embedding模型"
        )

    nid_to_idx = {int(nid): i for i, nid in enumerate(notes.id)}

    # 阶段二：只聚合仍有有效笔记的点赞，均值后再次归一化。
    print("[3/4] 聚合用户向量...")
    user_likes = fetch_user_likes(dsn)
    print(f"  共 {len(user_likes)} 个用户有点赞记录")

    # 阶段三：以维度序号为 member、坐标为 score，分批覆盖诊断键。
    print("[4/4] 写入Redis向量ZSet...")
    with get_redis_conn() as r:
        pipe = r.pipeline(transaction=False)
        written = 0
        for uid, nids in tqdm(user_likes.items(), desc="写用户向量"):
            valid_idxs = [nid_to_idx[n] for n in nids if n in nid_to_idx]
            if not valid_idxs:
                continue
            user_vec = embeddings[valid_idxs].mean(axis=0)
            norm = np.linalg.norm(user_vec)
            if norm > 0:
                user_vec = user_vec / norm
            key = f"rec:vector:user:{uid}"
            pipe.delete(key)
            for dim_i, val in enumerate(user_vec[:TOP_K_USER_VECTOR]):
                pipe.zadd(key, {str(dim_i): float(val)})
            written += 1
            if written % 500 == 0:
                pipe.execute()
                pipe = r.pipeline(transaction=False)
        pipe.execute()

    print("=" * 60)
    print("✅ Embedding构建完成！")
    print(f"  笔记向量维度: {embeddings.shape}")
    print(f"  用户向量写入: {written}")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Note embedding构建写Redis")
    parser.add_argument(
        "--model", default="tfidf", choices=["tfidf"], help="embedding模型类型"
    )
    parser.add_argument("--dim", type=int, default=EMBEDDING_DIM, help="向量维度")
    args = parser.parse_args()
    build_embeddings(args.model, args.dim)
