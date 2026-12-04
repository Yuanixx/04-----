#!/usr/bin/env python3
"""pgvector 向量表的最小写入层：格式化、覆盖率门禁与幂等落库。

被两个离线脚本共用：

- ``build_semantic_index.py``：内容语义空间（字符 n-gram TF-IDF + SVD）；
- ``export_recall_index.py``：训练好的双塔/SVD 召回空间。

抽出来的原因是这两个脚本必须保证「主键格式、冲突键、覆盖率判定」完全一致，
否则同一个 ``note_embedding`` 表里会出现两套口径。本模块不引入 sklearn / torch，
只依赖 numpy 与 psycopg2（延迟导入），因此可以在最小环境里单独跑。
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

import numpy as np


def vector_literal(vector: Sequence[float]) -> str:
    """把向量转成 pgvector 文本字面量，固定 6 位小数保证可复现。"""
    return "[" + ",".join(f"{float(value):.6f}" for value in vector) + "]"


def coverage(vectors: np.ndarray) -> float:
    """非零向量占比：衡量有多少物料真正得到了向量表示。"""
    if vectors.size == 0:
        return 0.0
    nonzero = np.any(vectors != 0.0, axis=1)
    return float(nonzero.sum()) / float(vectors.shape[0])


def enforce_coverage(actual: float, minimum: float) -> None:
    """覆盖率门禁：低于阈值说明大批物料没有向量，写入只会污染召回。

    Raises:
        ValueError: ``actual < minimum``。
    """
    if actual < minimum:
        raise ValueError(
            f"向量覆盖率 {actual:.4f} 低于门禁 {minimum:.4f}，请检查输入数据或模型产出"
        )


def persist_index(
    *,
    dsn: str,
    note_keys: Sequence[str],
    note_vectors: np.ndarray,
    user_keys: Sequence[str] = (),
    user_vectors: np.ndarray | None = None,
    model_name: str,
    model_version: str,
) -> dict[str, int]:
    """幂等写入 pgvector 的 ``note_embedding`` / ``user_embedding``。

    Args:
        dsn: PostgreSQL 连接串。
        note_keys: 笔记主键（字符串形式，写入时转 int）。
        note_vectors: 与 ``note_keys`` 同序的向量矩阵。
        user_keys: 用户主键。
        user_vectors: 与 ``user_keys`` 同序的向量矩阵。
        model_name: embedding 表里的模型名（主键之一）。
        model_version: 模型版本。

    Returns:
        dict: ``{"notes": n, "users": m}`` 实际提交行数。

    Raises:
        ValueError: 主键与向量行数不一致。
        ImportError: 运行环境缺少 psycopg2。

    Note:
        依赖 ``ON CONFLICT`` 做 upsert，重复执行不会产生重复行；
        函数内部单事务提交，失败整体回滚，不会留下半套索引。
    """
    if len(note_keys) != note_vectors.shape[0]:
        raise ValueError("笔记主键与向量行数不一致")
    if user_vectors is not None and len(user_keys) != user_vectors.shape[0]:
        raise ValueError("用户主键与向量行数不一致")
    try:
        import psycopg2  # 延迟导入：无数据库依赖的环境也能跑纯计算与测试
        from psycopg2.extras import execute_values
    except ImportError as error:  # pragma: no cover - 依赖缺失时给出明确指引
        raise ImportError("写入 pgvector 需要 psycopg2-binary") from error

    connection = psycopg2.connect(dsn)
    try:
        with connection, connection.cursor() as cursor:
            if note_keys:
                note_rows = [
                    (int(key), model_name, model_version, vector_literal(vector), int(vector.size))
                    for key, vector in zip(note_keys, note_vectors)
                ]
                execute_values(
                    cursor,
                    """
                    INSERT INTO note_embedding (note_id, model_name, model_version, embedding, dim)
                    VALUES %s
                    ON CONFLICT (note_id, model_name) DO UPDATE
                        SET model_version = EXCLUDED.model_version,
                            embedding = EXCLUDED.embedding,
                            dim = EXCLUDED.dim,
                            created_at = NOW()
                    """,
                    note_rows,
                    page_size=500,
                )
            if user_keys and user_vectors is not None and user_vectors.shape[0] > 0:
                user_rows = [
                    (int(key), model_name, model_version, vector_literal(vector), int(vector.size))
                    for key, vector in zip(user_keys, user_vectors)
                ]
                execute_values(
                    cursor,
                    """
                    INSERT INTO user_embedding (user_id, model_name, model_version, embedding, dim)
                    VALUES %s
                    ON CONFLICT (user_id, model_name) DO UPDATE
                        SET model_version = EXCLUDED.model_version,
                            embedding = EXCLUDED.embedding,
                            dim = EXCLUDED.dim,
                            created_at = NOW()
                    """,
                    user_rows,
                    page_size=500,
                )
    finally:
        connection.close()
    return {"notes": len(note_keys), "users": len(user_keys)}


def delete_model_rows(dsn: str, model_name: str) -> dict[str, int]:
    """删除同一模型名的历史行，返回两侧删除条数。

    Raises:
        ImportError: 运行环境缺少 psycopg2。
    """
    try:
        import psycopg2
    except ImportError as error:  # pragma: no cover - 依赖缺失时给出明确指引
        raise ImportError("清理旧向量需要 psycopg2-binary") from error

    connection = psycopg2.connect(dsn)
    try:
        with connection, connection.cursor() as cursor:
            cursor.execute(
                "DELETE FROM note_embedding WHERE model_name = %s", (model_name,)
            )
            deleted_notes = max(0, int(cursor.rowcount))
            cursor.execute(
                "DELETE FROM user_embedding WHERE model_name = %s", (model_name,)
            )
            deleted_users = max(0, int(cursor.rowcount))
    finally:
        connection.close()
    return {"notes": deleted_notes, "users": deleted_users}


def summarize_persist(persisted: Mapping[str, Any]) -> str:
    """把写入结果格式化成一行日志，两个脚本共用同一口径。"""
    return "notes={notes} users={users}".format(
        notes=int(persisted.get("notes", 0)),
        users=int(persisted.get("users", 0)),
    )
