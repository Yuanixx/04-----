#!/usr/bin/env python3
"""构建可重复的离线 Faiss/HNSW 合成基线。

该脚本用于验证 ANN 索引构建和检索链路，不产出 Java ``VectorIndexService`` 可消费的
线上向量。embedding 由 note id 和可选标签确定性生成，只适合管线测试与延迟基准；真实
召回仍以训练产物和 PostgreSQL/pgvector 为准。

索引默认写入仓库 ignored 的 ``.local/ml/faiss-hnsw``。数据库模式要求显式提供
``--pg-dsn`` 或 ``PG_DSN``，避免把本地凭据和机器路径固化进源码。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
from typing import Any

import numpy as np

try:
    import faiss
except ImportError:  # pragma: no cover - CI 只安装轻量 ML 依赖
    faiss = None


# 合成向量的固定维度：与 Serving 层 pgvector/pgvector 默认 embedding 维度一致，
# 改动会破坏与线上向量的可比性，必须同时修改 VECTOR_DIM 契约。
DIM = 128
PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_INDEX_DIR = PROJECT_ROOT / ".local" / "ml" / "faiss-hnsw"


def synthetic_embedding(note_id: int, tags: list[str] | None = None) -> np.ndarray:
    """返回 SHA-256 seeded、L2 归一化的 128 维合成向量。

    Args:
        note_id: 笔记 ID，作为向量种子的主体。
        tags: 可选标签列表；排序后拼进种子，同 ID 不同标签产生不同向量。

    Returns:
        np.ndarray: (DIM,) 的 float64 单位向量；零范数时 fail-fast。

    Note:
        纯函数：同输入永远同输出，跨进程可复现（不依赖 numpy 随机态）。
    """
    seed = f"note:{note_id}"
    if tags:
        seed += ":" + ",".join(sorted(tags))
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    rng = np.random.RandomState(int.from_bytes(digest[:4], "little"))
    vector = rng.randn(DIM).astype(np.float32)
    norm = np.linalg.norm(vector)
    if norm == 0:
        raise RuntimeError("synthetic embedding unexpectedly has zero norm")
    return vector / norm


def _require_faiss() -> Any:
    """返回已导入的 Faiss 模块；可选依赖缺失时给出可执行错误。"""
    if faiss is None:
        raise RuntimeError("需要可选依赖 faiss-cpu 才能构建或查询索引")
    return faiss


def _resolve_index_dir(index_dir: Path | str | None) -> Path:
    """把可空的索引目录参数解析为确定的 Path。

    Args:
        index_dir: 调用方指定的索引目录；None 表示使用模块级默认目录。

    Returns:
        Path: 解析后的目录路径，不检查存在性（由调用方按需 mkdir）。

    Note:
        纯路径运算，无文件系统副作用。
    """
    return Path(index_dir) if index_dir is not None else DEFAULT_INDEX_DIR


def build_index(
    note_ids: list[int],
    tags_map: dict[int, list[str]] | None = None,
    index_dir: Path | str | None = None,
) -> Any:
    """构建 HNSWFlat 索引并写入索引、ID 映射和契约元数据。

    Args:
        note_ids: 参与建索引的笔记 ID，非空且不得重复。
        tags_map: 可选 ``note_id -> 标签列表``；标签参与合成向量种子，
            使同 ID 不同标签产生不同向量。
        index_dir: 索引输出目录；None 时使用模块默认目录。

    Returns:
        Any: 已构建并写盘的 faiss 索引对象。

    Raises:
        ValueError: ID 列表为空或含重复项。
        RuntimeError: faiss-cpu 未安装。

    Note:
        副作用：向目标目录写入 note_index.faiss、note_ids.npy 与
        index_meta.json 三个文件（已存在则覆盖）。
    """
    module = _require_faiss()
    if not note_ids:
        raise ValueError("note_ids must not be empty")
    if len(set(note_ids)) != len(note_ids):
        raise ValueError("note_ids must be unique")

    target_dir = _resolve_index_dir(index_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    tags = tags_map or {}
    vectors = np.vstack(
        [synthetic_embedding(note_id, tags.get(note_id)) for note_id in note_ids]
    ).astype(np.float32)

    # HNSW 图参数取离线合成基线常用档：M=32 平衡内存与召回，efConstruction=200
    # 在建图质量与构建耗时之间取折中；仅影响基准测试，不约束线上索引配置。
    index = module.IndexHNSWFlat(DIM, 32)
    index.hnsw.efConstruction = 200
    index.add(vectors)
    module.write_index(index, str(target_dir / "note_index.faiss"))
    np.save(target_dir / "note_ids.npy", np.asarray(note_ids, dtype=np.int64))

    metadata = {
        "schemaVersion": 1,
        "purpose": "offline-synthetic-baseline",
        "embedding": "sha256-seeded-gaussian-v1",
        "dimension": DIM,
        "count": len(note_ids),
        "metric": "squared-l2",
        "indexType": "HNSWFlat",
        "hnsw": {"m": 32, "efConstruction": 200},
    }
    (target_dir / "index_meta.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Faiss 离线基线已构建: count={len(note_ids)}, dim={DIM}, path={target_dir}")
    return index


def search(
    query_vector: np.ndarray,
    top_k: int = 20,
    index_dir: Path | str | None = None,
) -> list[tuple[int, float]]:
    """查询离线索引，返回按 squared-L2 距离升序排列的 ``(note_id, distance)``。

    Args:
        query_vector: 形状必须为 (DIM,) 且全部有限的查询向量。
        top_k: 返回条数上限，正整数；实际返回 min(top_k, 索引规模)。
        index_dir: 索引所在目录；None 时使用模块默认目录。

    Returns:
        list[tuple[int, float]]: (note_id, squared_l2_distance) 升序列表。

    Raises:
        ValueError: 向量形状非法、含非有限值或 top_k 非正。
        RuntimeError: faiss 缺失，或索引文件与 ID 映射长度不一致（防止
            半成品目录被当作有效索引消费）。

    Note:
        每次调用重新读盘加载索引；批量查询场景应由调用方自行复用索引对象。
    """
    module = _require_faiss()
    if query_vector.shape != (DIM,):
        raise ValueError(
            f"query_vector must have shape ({DIM},), got {query_vector.shape}"
        )
    if not np.isfinite(query_vector).all():
        raise ValueError("query_vector must contain only finite values")
    if top_k <= 0:
        raise ValueError("top_k must be positive")

    target_dir = _resolve_index_dir(index_dir)
    index = module.read_index(str(target_dir / "note_index.faiss"))
    note_ids = np.load(target_dir / "note_ids.npy")
    if index.ntotal != len(note_ids):
        raise RuntimeError("Faiss index and note_ids mapping have different lengths")
    # efSearch 是查询期候选集大小：越大召回越准但延迟越高；64 是 HNSW 默认档，
    # 与 build 期的 efConstruction=200 解耦，查询精度应在部署前按延迟预算重调。
    index.hnsw.efSearch = 64
    limit = min(top_k, int(index.ntotal))
    distances, indices = index.search(
        query_vector.reshape(1, -1).astype(np.float32), limit
    )
    return [
        (int(note_ids[index_position]), float(distance))
        for distance, index_position in zip(distances[0], indices[0])
        if index_position >= 0
    ]


def load_approved_note_ids(pg_dsn: str) -> list[int]:
    """从 PostgreSQL 读取已审核笔记 ID；连接凭据只来自调用参数。"""
    try:
        import psycopg2
    except ImportError as exc:
        raise RuntimeError("数据库模式需要 psycopg2-binary") from exc

    connection = psycopg2.connect(pg_dsn)
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT id FROM note WHERE status = 'APPROVED' ORDER BY id")
            note_ids = [int(row[0]) for row in cursor.fetchall()]
    finally:
        connection.close()
    if not note_ids:
        raise RuntimeError("数据库中没有 APPROVED 笔记；合成验证请显式使用 --synthetic")
    return note_ids


def parse_args() -> argparse.Namespace:
    """解析数据源和输出目录；不连接数据库、不写文件。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--synthetic", action="store_true", help="使用 1..100 合成 note id"
    )
    parser.add_argument(
        "--pg-dsn", default=os.getenv("PG_DSN"), help="PostgreSQL DSN；也可用 PG_DSN"
    )
    parser.add_argument("--index-dir", type=Path, default=DEFAULT_INDEX_DIR)
    parser.add_argument("--top-k", type=int, default=5)
    return parser.parse_args()


def main() -> int:
    """构建所选数据源的索引并执行一次自身最近邻检查。"""
    args = parse_args()
    if args.top_k <= 0:
        raise ValueError("--top-k must be positive")
    if args.synthetic:
        note_ids = list(range(1, 101))
    elif args.pg_dsn:
        note_ids = load_approved_note_ids(args.pg_dsn)
    else:
        raise ValueError(
            "数据库模式必须提供 --pg-dsn 或 PG_DSN；合成模式使用 --synthetic"
        )

    build_index(note_ids, index_dir=args.index_dir)
    hits = search(synthetic_embedding(note_ids[0]), args.top_k, args.index_dir)
    if not hits or hits[0][0] != note_ids[0]:
        raise RuntimeError("self-neighbor verification failed")
    print(f"离线检索验证: note_id={note_ids[0]}, hits={hits}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
