#!/usr/bin/env python3
"""把训练好的召回模型导出成 pgvector 里的一个向量空间。

为什么需要这一层：``train_two_tower.py`` / ``train_svd.py`` 产出的是 ``.npy`` +
``id_mapping.json`` 的离线制品，而在线召回读的是 ``note_embedding`` /
``user_embedding``。中间必须有一次「维度校验 → 主键对齐 → L2 归一化 → 覆盖率门禁 →
按空间整批替换」的导出，否则在线只能退回到没有语义的占位向量。

空间身份由 ``--model-name``/``--model-version`` 决定，必须与 TS 侧
``backend/ts-app/src/recommend/retrieval/retrieval-space.ts`` 里的常量逐字一致；
不一致时在线查询会读不到数据（而不是读到错误空间的数据），这是刻意的失败方式。

流程：
1. 读 bundle：``user_embeddings.npy``/``note_embeddings.npy``/``id_mapping.json``；
2. 校验维度恒为 ``EMBEDDING_DIM``（128），映射长度与向量行数一致且索引连续；
3. 按索引把行还原成真实主键，逐行 L2 归一化（零向量保持为零）；
4. 覆盖率门禁：非零向量占比不足时拒绝写库，避免整批空向量污染召回；
5. 同一事务内先删同模型名旧行再批量 upsert，保证重跑幂等且不残留过期物料；
6. 输出清单（含每个输入文件的 SHA256），供训练/发布链路追溯。

运行示例::

    python ml/scripts/export_recall_index.py \\
        --bundle /tmp/models/two_tower \\
        --model-name two-tower-v1 --model-version 1 \\
        --dsn "$DATABASE_URL" --min-coverage 0.95 \\
        --output-dir artifacts/recall
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

import numpy as np  # noqa: E402

from scripts.baseline_data import EMBEDDING_DIM  # noqa: E402
from scripts.embedding_store import (  # noqa: E402
    coverage,
    delete_model_rows,
    enforce_coverage,
    persist_index,
)

RECALL_MODEL_NAME = "two-tower-v1"
RECALL_MODEL_VERSION = "1"
MANIFEST_SCHEMA_VERSION = "recall-index-v1"
DEFAULT_MIN_COVERAGE = 0.95
USER_EMBEDDINGS_FILE = "user_embeddings.npy"
NOTE_EMBEDDINGS_FILE = "note_embeddings.npy"
ID_MAPPING_FILE = "id_mapping.json"


@dataclass(frozen=True)
class RecallBundle:
    """一次导出的输入：已对齐到真实主键的用户/笔记向量与可追溯的输入指纹。"""

    user_ids: list[int]
    user_vectors: np.ndarray
    note_ids: list[int]
    note_vectors: np.ndarray
    embedding_dim: int
    source_files: dict[str, str]
    source_bundle: str


def _sha256(path: Path) -> str:
    """计算文件 SHA256，用于清单追溯；缺失文件直接报错，不静默产出无指纹清单。"""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_json(path: Path) -> dict[str, Any]:
    """读取 JSON 文件并确认顶层是对象，避免把列表当成映射用。"""
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"{path} 顶层必须是 JSON 对象")
    return payload


def align_vectors(
    mapping: Mapping[str, Any],
    vectors: np.ndarray,
    *,
    label: str,
    allow_zero: bool = False,
) -> tuple[list[int], np.ndarray]:
    """按索引把向量行还原成真实主键。

    Args:
        mapping: ``{"<id>": <index>}`` 形式的词表映射，由训练脚本导出。
        vectors: 与词表等长的二维向量矩阵。
        label: 错误信息里的对象名（user/note），便于定位是哪一侧不一致。
        allow_zero: 是否允许主键 0。数据库导出必须保持默认 False；离线研究数据
            （如 Qilin 的 0-based user_idx）需要显式开启，不能静默放宽门禁。

    Returns:
        tuple: ``(ids, ordered_vectors)``；``ids[i]`` 对应 ``ordered_vectors[i]``。

    Raises:
        ValueError: 映射为空、索引非整数/重复/不连续、主键非正整数或行数与映射不符。

    Note:
        索引必须恰好是 ``0..n-1`` 的一个排列：训练脚本按 ``arange(len(vocab))``
        逐行推理，出现空洞或重复说明 bundle 被手工改过，宁可报错也不猜。
    """
    if vectors.ndim != 2:
        raise ValueError(f"{label} 向量必须是二维矩阵，实际形状 {vectors.shape}")
    if len(mapping) == 0:
        raise ValueError(f"{label} 词表映射为空")
    if vectors.shape[0] != len(mapping):
        raise ValueError(
            f"{label} 向量行数 {vectors.shape[0]} 与词表长度 {len(mapping)} 不一致"
        )

    indexed: dict[int, int] = {}
    for raw_id, raw_index in mapping.items():
        try:
            index = int(raw_index)
            primary_key = int(str(raw_id).strip())
        except (TypeError, ValueError) as error:
            raise ValueError(
                f"{label} 映射项非法: {raw_id!r} -> {raw_index!r}"
            ) from error
        if primary_key < 0 or (primary_key == 0 and not allow_zero):
            raise ValueError(f"{label} 主键必须为正整数，实际 {primary_key}")
        if index in indexed:
            raise ValueError(f"{label} 索引 {index} 重复出现")
        indexed[index] = primary_key

    if sorted(indexed) != list(range(len(indexed))):
        raise ValueError(f"{label} 索引必须是 0..{len(indexed) - 1} 的连续排列")

    ids = [indexed[index] for index in range(len(indexed))]
    return ids, vectors


def l2_normalize(vectors: np.ndarray) -> np.ndarray:
    """逐行 L2 归一化；零行保持为零（无表征不伪装成有表征）。"""
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    safe = np.where(norms > 0.0, norms, 1.0)
    return (vectors / safe).astype(np.float32, copy=False)


def load_bundle(bundle_dir: Path) -> RecallBundle:
    """读取并校验训练 bundle。

    Args:
        bundle_dir: 训练输出目录，必须包含用户/笔记 ``.npy`` 与 ``id_mapping.json``。

    Returns:
        RecallBundle: 已对齐主键、已归一化的向量与输入文件指纹。

    Raises:
        ValueError: 目录或文件缺失、维度不等于 128、映射与向量不一致。
    """
    if not bundle_dir.is_dir():
        raise ValueError(f"{bundle_dir} 不是有效目录")

    user_path = bundle_dir / USER_EMBEDDINGS_FILE
    note_path = bundle_dir / NOTE_EMBEDDINGS_FILE
    mapping_path = bundle_dir / ID_MAPPING_FILE
    for path in (user_path, note_path, mapping_path):
        if not path.is_file():
            raise ValueError(f"缺少 bundle 文件 {path.name}（目录 {bundle_dir}）")

    id_mapping = _load_json(mapping_path)
    declared_dim = int(id_mapping.get("embedding_dim", 0) or 0)
    if declared_dim != EMBEDDING_DIM:
        raise ValueError(
            f"id_mapping.embedding_dim={declared_dim} 与 pgvector 契约 {EMBEDDING_DIM} 不一致"
        )

    user_vectors = np.load(user_path, allow_pickle=False)
    note_vectors = np.load(note_path, allow_pickle=False)
    for label, matrix in (("user", user_vectors), ("note", note_vectors)):
        if matrix.ndim != 2 or matrix.shape[1] != EMBEDDING_DIM:
            raise ValueError(
                f"{label} 向量形状 {matrix.shape} 违反 (*, {EMBEDDING_DIM}) 契约"
            )
        if not np.all(np.isfinite(matrix)):
            raise ValueError(f"{label} 向量含 NaN/Infinity，拒绝导出")

    user_ids, user_vectors = align_vectors(
        id_mapping.get("user_id_to_idx", {}), user_vectors, label="user"
    )
    note_ids, note_vectors = align_vectors(
        id_mapping.get("note_id_to_idx", {}), note_vectors, label="note"
    )

    return RecallBundle(
        user_ids=user_ids,
        user_vectors=l2_normalize(user_vectors),
        note_ids=note_ids,
        note_vectors=l2_normalize(note_vectors),
        embedding_dim=EMBEDDING_DIM,
        source_files={
            USER_EMBEDDINGS_FILE: _sha256(user_path),
            NOTE_EMBEDDINGS_FILE: _sha256(note_path),
            ID_MAPPING_FILE: _sha256(mapping_path),
        },
        source_bundle=str(bundle_dir),
    )


def delete_space_rows(dsn: str, model_name: str) -> int:
    """删除同模型名的历史行，返回删除条数。

    与写入分开两次连接执行：先删后写在任一步失败时不会留下半套索引，
    重复运行也只会得到“当前 bundle 的那一份”数据。
    """
    deleted = delete_model_rows(dsn, model_name)
    return int(deleted["notes"]) + int(deleted["users"])


def build_manifest(
    bundle: RecallBundle,
    *,
    model_name: str,
    model_version: str,
    note_coverage: float,
    user_coverage: float,
    min_coverage: float,
    persisted: Mapping[str, int],
) -> dict[str, Any]:
    """构造可归档的导出清单：记录空间身份、规模、覆盖率与输入指纹。"""
    return {
        "schema": MANIFEST_SCHEMA_VERSION,
        "model_name": model_name,
        "model_version": model_version,
        "dim": int(bundle.embedding_dim),
        "source_bundle": bundle.source_bundle,
        "source_files": dict(bundle.source_files),
        "rows": {
            "notes": len(bundle.note_ids),
            "users": len(bundle.user_ids),
        },
        "coverage": {
            "notes": round(float(note_coverage), 6),
            "users": round(float(user_coverage), 6),
            "min_required": round(float(min_coverage), 6),
        },
        "persisted": dict(persisted),
        "note_ids": {"min": min(bundle.note_ids), "max": max(bundle.note_ids)},
    }


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="导出训练 bundle 到 pgvector 向量空间")
    parser.add_argument("--bundle", type=Path, required=True, help="训练输出目录")
    parser.add_argument("--model-name", default=RECALL_MODEL_NAME, help="空间模型名")
    parser.add_argument("--model-version", default=RECALL_MODEL_VERSION)
    parser.add_argument("--dsn", default=None, help="PostgreSQL 连接串；缺省只做校验")
    parser.add_argument(
        "--min-coverage",
        type=float,
        default=DEFAULT_MIN_COVERAGE,
        help="非零向量占比门禁",
    )
    parser.add_argument("--output-dir", type=Path, default=None, help="清单导出目录")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只做维度/覆盖率校验并输出清单，不写数据库",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：加载 bundle → 覆盖率门禁 → （可选）整批替换写库 → 输出清单。"""
    args = parse_args(argv)
    bundle = load_bundle(args.bundle)

    note_coverage = coverage(bundle.note_vectors)
    user_coverage = coverage(bundle.user_vectors)
    enforce_coverage(note_coverage, args.min_coverage)
    enforce_coverage(user_coverage, args.min_coverage)

    persisted = {"notes": 0, "users": 0}
    deleted = 0
    if args.dsn is not None and not args.dry_run:
        deleted = delete_space_rows(args.dsn, args.model_name)
        persisted = persist_index(
            dsn=args.dsn,
            note_keys=[str(note_id) for note_id in bundle.note_ids],
            note_vectors=bundle.note_vectors,
            user_keys=[str(user_id) for user_id in bundle.user_ids],
            user_vectors=bundle.user_vectors,
            model_name=args.model_name,
            model_version=args.model_version,
        )

    manifest = build_manifest(
        bundle,
        model_name=args.model_name,
        model_version=args.model_version,
        note_coverage=note_coverage,
        user_coverage=user_coverage,
        min_coverage=args.min_coverage,
        persisted=persisted,
    )
    manifest["deleted_before_write"] = deleted

    if args.output_dir is not None:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        (args.output_dir / "recall_manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    print(
        "recall index exported: model={name}@v{version} notes={notes} users={users} "
        "note_coverage={note_cov} user_coverage={user_cov} persisted={persisted}".format(
            name=args.model_name,
            version=args.model_version,
            notes=len(bundle.note_ids),
            users=len(bundle.user_ids),
            note_cov=manifest["coverage"]["notes"],
            user_cov=manifest["coverage"]["users"],
            persisted=persisted,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
