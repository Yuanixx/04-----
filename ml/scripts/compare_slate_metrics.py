"""在一批训练产物（bundle）上做可对齐的列表级对比。

为什么需要它：两次训练如果物品词表不同，「各自能打分的验证行」就不是同一批，
直接比较两份 `artifact_metadata.json` 里的 NDCG 会把「评估集合不同」当成「模型
更好」。本脚本先取所有 bundle 都能打分的公共验证行，再在同一批请求上分别算
NDCG@K / Recall@K / 覆盖率，差值才有意义。

只依赖 numpy/pandas 与 bundle 里的 ``user_embeddings.npy`` / ``note_embeddings.npy``
/ ``id_mapping.json``，不需要 torch；验证切分复用 ``baseline_data.time_based_split``，
与训练脚本严格一致。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

from scripts.baseline_data import time_based_split
from scripts.ranking_metrics import slate_metrics


def _load_bundle(path: Path) -> tuple[dict[str, int], np.ndarray, np.ndarray]:
    """读取 bundle 的 id 映射与双侧向量。"""
    mapping = json.loads((path / "id_mapping.json").read_text(encoding="utf-8"))
    users = np.load(path / "user_embeddings.npy")
    notes = np.load(path / "note_embeddings.npy")
    return mapping, users, notes


def _score_rows(
    mapping: dict,
    users: np.ndarray,
    notes: np.ndarray,
    frame: pd.DataFrame,
) -> tuple[np.ndarray, np.ndarray]:
    """对逐行曝光打分；返回 (可打分掩码, 分数)。

    无法打分的行（用户或笔记不在该 bundle 词表）掩码为 False、分数记 0，
    由调用方取交集，避免用 0 分冒充「最不相关」。
    """
    user_index = frame["user_id"].astype(str).map(mapping["user_id_to_idx"])
    note_index = frame["note_id"].astype(str).map(mapping["note_id_to_idx"])
    known = user_index.notna() & note_index.notna()
    scores = np.zeros(len(frame), dtype=np.float64)
    if bool(known.any()):
        u_idx = user_index.loc[known].to_numpy(dtype=np.int64)
        n_idx = note_index.loc[known].to_numpy(dtype=np.int64)
        scores[known.to_numpy()] = np.einsum(
            "ij,ij->i", users[u_idx], notes[n_idx]
        )
    return known.to_numpy(), scores


def main() -> int:
    """命令行入口：解析 bundle 列表、取公共验证行、输出对比 JSON。"""
    parser = argparse.ArgumentParser(description="bundle 列表级指标对比")
    parser.add_argument("--interactions", type=Path, required=True)
    parser.add_argument(
        "--bundle",
        action="append",
        required=True,
        metavar="NAME=DIR",
        help="一次对比一个 bundle，可重复；NAME 用于输出键",
    )
    parser.add_argument("--k", type=int, default=10)
    parser.add_argument("--label-column", default="label_ctr")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    frame = pd.read_csv(args.interactions)
    _, val_idx = time_based_split(frame)
    validation = frame.iloc[val_idx].reset_index(drop=True)
    if args.label_column not in validation.columns:
        validation[args.label_column] = (
            validation["event_type"].astype(str).eq("click").astype(np.float64)
        )

    per_bundle: dict[str, dict] = {}
    known_masks: list[np.ndarray] = []
    for spec in args.bundle:
        name, _, directory = spec.partition("=")
        if not name or not directory:
            raise ValueError(f"--bundle 需要 NAME=DIR 形式，实际 {spec!r}")
        mapping, users, notes = _load_bundle(Path(directory))
        known, scores = _score_rows(mapping, users, notes, validation)
        per_bundle[name] = {
            "directory": directory,
            "users": int(users.shape[0]),
            "items": int(notes.shape[0]),
            "scoreable_rows": int(known.sum()),
            "scores": scores,
        }
        known_masks.append(known)

    common = np.logical_and.reduce(known_masks)
    if not bool(common.any()):
        raise ValueError("没有一行能被所有 bundle 打分，无法做对齐比较")

    result: dict[str, object] = {
        "interactions": str(args.interactions),
        "validation_rows": int(len(validation)),
        "common_rows": int(common.sum()),
        "k": args.k,
        "bundles": {},
    }
    scored = validation.loc[common].reset_index(drop=True)
    group_columns = (
        ("request_id",) if "request_id" in scored.columns else ("user_id", "timestamp")
    )
    for name, info in per_bundle.items():
        metrics = slate_metrics(
            scored.assign(score=info["scores"][common]),
            score_column="score",
            label_column=args.label_column,
            group_columns=group_columns,
            k_values=(args.k,),
        )
        result["bundles"][name] = {
            "directory": info["directory"],
            "users": info["users"],
            "items": info["items"],
            "scoreable_rows": info["scoreable_rows"],
            "metrics": {key: float(value) for key, value in metrics.items()},
        }

    names = list(result["bundles"])
    if len(names) == 2:
        first, second = (result["bundles"][name]["metrics"] for name in names)
        result["delta"] = {
            key: float(second[key] - first[key])
            for key in first
            if key in second and key.startswith(("ndcg", "recall", "coverage"))
        }

    payload = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(payload + "\n", encoding="utf-8")
    print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
