#!/usr/bin/env python3
"""语义召回索引：字符 n-gram TF-IDF + SVD 生成 128 维向量并写入 pgvector。

为什么这么做：现有向量召回依赖外部写入的 user/item embedding，仓库内没有可复现的
生成器。本脚本用纯离线的字符 n-gram 词袋 + 截断 SVD（LSA）产出 128 维稠密语义向量，
不依赖预训练模型或外网下载，却能把标题/正文/类目/标签里的共现结构压缩进与
``note_embedding`` 契约一致的维度，从而让“语义近邻”这条召回路径真正可跑。

流程：
1. 读取笔记/物料表，按固定顺序拼接可用文本列（标题/正文/描述/类目/标签）；
2. 字符 n-gram（默认 2-4）TF-IDF，sublinear_tf 抑制长文支配；
3. TruncatedSVD 降到 128 维，逐行 L2 归一化到单位球（余弦距离才有意义）；
4. 可选：用正反馈交互把笔记向量聚合成用户向量（均值后再归一化）；
5. 覆盖率门禁（非零向量占比）通过后，以 ``ON CONFLICT`` 幂等写入
   ``note_embedding`` / ``user_embedding``，模型名固定为 ``sem-ngram-v1``。

维度不足时（样本或词表太小）自动降低有效分量并把剩余维度补零，保证输出恒为
``EMBEDDING_DIM``；零向量保持为零（无文本可编码的物料不伪装成有语义）。

运行示例::

    python ml/scripts/build_semantic_index.py \\
        --items ml/data/notes.csv --interactions ml/data/interactions.csv \\
        --dsn "$DATABASE_URL" --min-coverage 0.95 --output-dir artifacts/semantic
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
from sklearn.decomposition import TruncatedSVD  # noqa: E402
from sklearn.feature_extraction.text import TfidfVectorizer  # noqa: E402

from scripts.baseline_data import EMBEDDING_DIM, POSITIVE_EVENT_TYPES  # noqa: E402

SEMANTIC_MODEL_NAME = "sem-ngram-v1"
SEMANTIC_MODEL_VERSION = "1"
MANIFEST_SCHEMA_VERSION = "semantic-index-v1"
DEFAULT_NGRAM_MIN = 2
DEFAULT_NGRAM_MAX = 4
DEFAULT_MAX_FEATURES = 200_000
DEFAULT_MIN_COVERAGE = 0.95
DEFAULT_SEED = 42
TEXT_SEPARATOR = " | "

# 文本列的固定拼接顺序：顺序即编码内容，改变顺序会让历史向量失去可比性。
TEXT_COLUMN_CANDIDATES = (
    "title",
    "description",
    "content",
    "category_l1",
    "category_l2",
    "category_l3",
    "category",
    "tags",
)


@dataclass(frozen=True)
class SemanticIndex:
    """一次索引构建的产物：主键、向量与可归档的构建元数据。"""

    keys: list[str]
    vectors: np.ndarray
    manifest: dict[str, Any]


def _text(value: Any) -> str:
    """把单元格规范成单行文本；空值、NaN 与列表（标签）都转成可编码字符串。"""
    if value is None:
        return ""
    if isinstance(value, float) and np.isnan(value):
        return ""
    if isinstance(value, (list, tuple, set)):
        return " ".join(str(item) for item in value)
    return " ".join(str(value).split())


def compose_texts(frame: pd.DataFrame) -> list[str]:
    """按固定列序拼接每行可用文本。

    Args:
        frame: 含任意若干文本列的表。

    Returns:
        list: 与行等长的文本列表；全部列为空的行得到空串。

    Note:
        只拼接实际存在的列，避免不同数据源因缺列而被整体拒绝；列顺序固定，
        保证同一行内容在不同批次产出相同文本。
    """
    columns = [name for name in TEXT_COLUMN_CANDIDATES if name in frame.columns]
    if not columns:
        raise ValueError(
            "没有可用文本列，至少需要以下之一：" + "、".join(TEXT_COLUMN_CANDIDATES)
        )
    texts: list[str] = []
    for _, row in frame.iterrows():
        parts = [text for text in (_text(row[column]) for column in columns) if text]
        texts.append(TEXT_SEPARATOR.join(parts))
    return texts


def fit_semantic_embeddings(
    texts: Sequence[str],
    *,
    dim: int = EMBEDDING_DIM,
    ngram_min: int = DEFAULT_NGRAM_MIN,
    ngram_max: int = DEFAULT_NGRAM_MAX,
    max_features: int = DEFAULT_MAX_FEATURES,
    seed: int = DEFAULT_SEED,
) -> tuple[np.ndarray, dict[str, Any]]:
    """字符 n-gram TF-IDF + TruncatedSVD，返回 L2 归一化的稠密向量与元数据。

    Args:
        texts: 每行一个文本。
        dim: 目标维度，默认与 pgvector 列契约一致（128）。
        ngram_min: 字符 n-gram 下界。
        ngram_max: 字符 n-gram 上界。
        max_features: TF-IDF 词表上限，控制内存。
        seed: SVD 随机种子，固定后输出可复现。

    Returns:
        tuple: ``(vectors, meta)``；``vectors`` 形状恒为 ``(len(texts), dim)`` float32。

    Raises:
        ValueError: 文本为空、dim 非正、n-gram 区间非法或词表为空。

    Note:
        有效分量取 ``min(dim, n_samples-1, n_features-1)``，样本或词表过小时降维并把
        尾部补零，既满足固定维度契约，也避免 SVD 报错；零行（无文本）保持零向量。
    """
    if not texts:
        raise ValueError("文本为空，无法构建语义索引")
    if dim <= 0:
        raise ValueError("dim 必须为正")
    if ngram_min <= 0 or ngram_max < ngram_min:
        raise ValueError("n-gram 区间非法")

    vectorizer = TfidfVectorizer(
        analyzer="char_wb",
        ngram_range=(ngram_min, ngram_max),
        min_df=1,
        max_features=max_features,
        sublinear_tf=True,
        dtype=np.float32,
    )
    matrix = vectorizer.fit_transform(texts)
    n_samples, n_features = matrix.shape
    if n_features < 2:
        raise ValueError("词表特征数不足（需要至少 2 个字符 n-gram）")

    components = max(1, min(dim, n_samples - 1, n_features - 1))
    svd = TruncatedSVD(n_components=components, random_state=seed)
    reduced = svd.fit_transform(matrix).astype(np.float32, copy=False)

    vectors = np.zeros((n_samples, dim), dtype=np.float32)
    vectors[:, :components] = reduced
    vectors = _l2_normalize(vectors)

    meta = {
        "samples": int(n_samples),
        "vocabulary_size": int(n_features),
        "requested_dim": int(dim),
        "effective_components": int(components),
        "explained_variance": round(float(svd.explained_variance_ratio_.sum()), 6),
        "ngram_range": [int(ngram_min), int(ngram_max)],
        "seed": int(seed),
        "coverage": round(float(coverage(vectors)), 6),
    }
    return vectors, meta


def _l2_normalize(vectors: np.ndarray) -> np.ndarray:
    """逐行 L2 归一化；零行保持为零，避免除零产生 NaN。"""
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    safe = np.where(norms > 0.0, norms, 1.0)
    return (vectors / safe).astype(np.float32, copy=False)


def coverage(vectors: np.ndarray) -> float:
    """非零向量占比：衡量有多少物料真正得到了语义表示。"""
    if vectors.size == 0:
        return 0.0
    nonzero = np.any(vectors != 0.0, axis=1)
    return float(nonzero.sum()) / float(vectors.shape[0])


def build_note_index(
    frame: pd.DataFrame,
    *,
    key_column: str = "note_id",
    dim: int = EMBEDDING_DIM,
    ngram_min: int = DEFAULT_NGRAM_MIN,
    ngram_max: int = DEFAULT_NGRAM_MAX,
    max_features: int = DEFAULT_MAX_FEATURES,
    seed: int = DEFAULT_SEED,
) -> SemanticIndex:
    """从笔记/物料表构建语义索引。

    Args:
        frame: 含 ``key_column`` 与至少一个文本列的表。
        key_column: 主键列名（笔记表用 ``note_id``，物料表用 ``item_id``）。
        dim: 向量维度。
        ngram_min/ngram_max: 字符 n-gram 区间。
        max_features: TF-IDF 词表上限。
        seed: SVD 随机种子。

    Returns:
        SemanticIndex: 主键列表、向量矩阵与构建元数据。

    Raises:
        ValueError: 缺少主键列、主键为空或全部文本为空。
    """
    if key_column not in frame.columns:
        raise ValueError(f"缺少主键列 {key_column}")
    if frame.empty:
        raise ValueError("输入表为空")

    keys = [_text(value) for value in frame[key_column].tolist()]
    if any(not key for key in keys):
        raise ValueError(f"{key_column} 存在空值，无法建立主键")
    if len(set(keys)) != len(keys):
        raise ValueError(f"{key_column} 存在重复，索引构建前需先去重")

    texts = compose_texts(frame)
    vectors, meta = fit_semantic_embeddings(
        texts,
        dim=dim,
        ngram_min=ngram_min,
        ngram_max=ngram_max,
        max_features=max_features,
        seed=seed,
    )
    manifest = {
        "schema": MANIFEST_SCHEMA_VERSION,
        "model_name": SEMANTIC_MODEL_NAME,
        "model_version": SEMANTIC_MODEL_VERSION,
        "key_column": key_column,
        "dim": int(dim),
        "rows": len(keys),
        **meta,
    }
    return SemanticIndex(keys=keys, vectors=vectors, manifest=manifest)


def build_user_embeddings(
    interactions: pd.DataFrame,
    note_vectors: Mapping[str, np.ndarray],
    *,
    dim: int = EMBEDDING_DIM,
    positive_events: Iterable[str] = POSITIVE_EVENT_TYPES,
) -> tuple[list[str], np.ndarray, dict[str, Any]]:
    """把用户的正反馈笔记向量聚合成用户向量（均值后归一化）。

    Args:
        interactions: 含 ``user_id``/``note_id``/``event_type`` 的交互表。
        note_vectors: ``note_id → 向量`` 映射。
        dim: 输出维度。
        positive_events: 视为正反馈的事件类型集合。

    Returns:
        tuple: ``(user_ids, vectors, stats)``；没有任何正反馈命中笔记的用户被跳过。

    Raises:
        ValueError: 缺少必需列。

    Note:
        只统计明确正反馈事件，view 曝光不计入，避免把“被推过”当成“喜欢”；
        同一用户对同一笔记的多次互动只算一次，防止重度用户被单条内容带偏。
    """
    for column in ("user_id", "note_id", "event_type"):
        if column not in interactions.columns:
            raise ValueError(f"交互表缺少列 {column}")

    positives = interactions[
        interactions["event_type"].isin(set(positive_events))
    ]
    sums: dict[str, np.ndarray] = {}
    counts: dict[str, int] = {}
    seen: set[tuple[str, str]] = set()
    for user_id, note_id, event_type in zip(
        positives["user_id"].tolist(),
        positives["note_id"].tolist(),
        positives["event_type"].tolist(),
    ):
        user_key = _text(user_id)
        note_key = _text(note_id)
        if not user_key or not note_key or event_type is None:
            continue
        pair = (user_key, note_key)
        if pair in seen:
            continue
        seen.add(pair)
        vector = note_vectors.get(note_key)
        if vector is None:
            continue
        accumulator = sums.get(user_key)
        if accumulator is None:
            sums[user_key] = np.asarray(vector, dtype=np.float32).copy()
            counts[user_key] = 1
        else:
            accumulator += np.asarray(vector, dtype=np.float32)
            counts[user_key] += 1

    user_ids: list[str] = []
    rows: list[np.ndarray] = []
    for user_key in sorted(sums):
        divisor = max(1, counts.get(user_key, 1))
        rows.append(sums[user_key] / float(divisor))
        user_ids.append(user_key)
    if not rows:
        return [], np.zeros((0, dim), dtype=np.float32), {
            "users": 0,
            "matched_events": 0,
        }
    vectors = _l2_normalize(np.vstack(rows).astype(np.float32, copy=False))
    stats = {
        "users": int(vectors.shape[0]),
        "matched_events": int(len(seen)),
    }
    return user_ids, vectors, stats


def vector_literal(vector: Sequence[float]) -> str:
    """把向量转成 pgvector 文本字面量，固定 6 位小数保证可复现。"""
    return "[" + ",".join(f"{float(value):.6f}" for value in vector) + "]"


def enforce_coverage(actual: float, minimum: float) -> None:
    """覆盖率门禁：低于阈值说明文本缺失严重，写入索引只会污染召回。

    Raises:
        ValueError: ``actual < minimum``。
    """
    if actual < minimum:
        raise ValueError(
            f"语义覆盖率 {actual:.4f} 低于门禁 {minimum:.4f}，请检查文本字段是否为空"
        )


def persist_index(
    *,
    dsn: str,
    note_keys: Sequence[str],
    note_vectors: np.ndarray,
    user_keys: Sequence[str] = (),
    user_vectors: np.ndarray | None = None,
    model_name: str = SEMANTIC_MODEL_NAME,
    model_version: str = SEMANTIC_MODEL_VERSION,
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
        依赖 ``ON CONFLICT (note_id, model_name)`` 做 upsert，重复执行不会产生重复行；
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


def load_frame(path: Path) -> pd.DataFrame:
    """读取 CSV/JSONL/Parquet 输入表。"""
    if not path.is_file():
        raise ValueError(f"{path} 不存在")
    suffix = path.suffix.lower()
    if suffix == ".csv":
        return pd.read_csv(path)
    if suffix == ".jsonl":
        rows = [
            json.loads(line)
            for line in path.read_text(encoding="utf-8-sig").splitlines()
            if line.strip()
        ]
        if not rows:
            raise ValueError(f"{path} 没有数据行")
        return pd.DataFrame(rows)
    if suffix == ".json":
        return pd.read_json(path)
    if suffix in (".parquet", ".pq"):
        return pd.read_parquet(path)
    raise ValueError(f"{path} 扩展名需为 .csv/.jsonl/.json/.parquet")


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="构建语义召回索引")
    parser.add_argument("--items", type=Path, required=True, help="笔记/物料表")
    parser.add_argument("--interactions", type=Path, default=None, help="交互表（可选，用于用户向量）")
    parser.add_argument("--key-column", default="note_id", help="主键列名")
    parser.add_argument("--dsn", default=None, help="PostgreSQL 连接串；缺省只导出文件")
    parser.add_argument("--model-name", default=SEMANTIC_MODEL_NAME, help="模型名")
    parser.add_argument("--model-version", default=SEMANTIC_MODEL_VERSION, help="模型版本")
    parser.add_argument("--dim", type=int, default=EMBEDDING_DIM, help="向量维度")
    parser.add_argument("--ngram-min", type=int, default=DEFAULT_NGRAM_MIN)
    parser.add_argument("--ngram-max", type=int, default=DEFAULT_NGRAM_MAX)
    parser.add_argument("--max-features", type=int, default=DEFAULT_MAX_FEATURES)
    parser.add_argument("--min-coverage", type=float, default=DEFAULT_MIN_COVERAGE)
    parser.add_argument("--output-dir", type=Path, default=None, help="导出目录")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只构建并校验覆盖率，不写数据库",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：构建索引、（可选）聚合用户向量、（可选）写库并导出清单。"""
    args = parse_args(argv)
    items = load_frame(args.items)
    index = build_note_index(
        items,
        key_column=args.key_column,
        dim=args.dim,
        ngram_min=args.ngram_min,
        ngram_max=args.ngram_max,
        max_features=args.max_features,
    )
    enforce_coverage(float(index.manifest["coverage"]), args.min_coverage)
    index.manifest["model_name"] = args.model_name
    index.manifest["model_version"] = args.model_version

    user_keys: list[str] = []
    user_vectors: np.ndarray | None = None
    if args.interactions is not None:
        note_vectors = {
            key: index.vectors[row] for row, key in enumerate(index.keys)
        }
        user_keys, user_vectors, stats = build_user_embeddings(
            load_frame(args.interactions), note_vectors, dim=args.dim
        )
        index.manifest["user_vectors"] = stats

    persisted = {"notes": 0, "users": 0}
    if args.dsn is not None and not args.dry_run:
        persisted = persist_index(
            dsn=args.dsn,
            note_keys=index.keys,
            note_vectors=index.vectors,
            user_keys=user_keys,
            user_vectors=user_vectors,
            model_name=args.model_name,
            model_version=args.model_version,
        )
    index.manifest["persisted"] = persisted

    if args.output_dir is not None:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        (args.output_dir / "semantic_manifest.json").write_text(
            json.dumps(index.manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        np.savez_compressed(
            args.output_dir / "semantic_embeddings.npz",
            keys=np.asarray(index.keys),
            vectors=index.vectors,
            user_keys=np.asarray(user_keys),
            user_vectors=(
                user_vectors
                if user_vectors is not None
                else np.zeros((0, args.dim), dtype=np.float32)
            ),
        )
    print(
        "semantic index built: rows={rows} coverage={coverage} components={effective_components} "
        "users={users} persisted={persisted}".format(
            rows=index.manifest["rows"],
            coverage=index.manifest["coverage"],
            effective_components=index.manifest["effective_components"],
            users=len(user_keys),
            persisted=persisted,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
