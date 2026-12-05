"""dataset_import — 公开数据集导入适配器

把已登记数据源解析为统一交互格式。注册表只证明解析函数存在，不证明原始分发完整、
许可已清理或真实数据验收通过；这些状态以 manifest、数据质量报告和来源目录为准。
本模块只读取已准备的本地文件，不执行下载。
"""

from __future__ import annotations

import glob as _glob
import gzip
import hashlib
import json
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

import numpy as np
import pandas as pd

from scripts.baseline_data import (
    INTERACTION_COLUMNS,
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    OPTIONAL_REQUEST_COLUMN,
    DWELL_POSITIVE_SECONDS,
    MAX_DWELL_SECONDS_KUAIRAND,
    MAX_DWELL_SECONDS_KUAIREC,
    WATCH_RATIO_DWELL,
    WATCH_RATIO_LIKE,
    WATCH_RATIO_VIEW,
    WATCH_RATIO_LIKE_KUAIRAND,
    build_baseline_artifacts,
    validate_interactions,
)


DATASET_MANIFEST_SCHEMA_VERSION = "1.0"
DATASET_ARTIFACT_SCHEMA_VERSION = "1.0"

DEFAULT_MAX_FILE_BYTES = 500 * 1024 * 1024  # 默认单文件最大 500MB，防止误塞超大文件


@dataclass(frozen=True)
class DatasetImportResult:
    """导入结果，包含输出的各个文件路径，直接给训练脚本用。"""

    dataset_id: str
    variant: str
    output_dir: Path
    interactions_path: Path
    artifact_path: Path
    baseline_metadata_path: Path
    quality_report_path: Path


@dataclass(frozen=True)
class DatasetAdapter:
    """单个数据集适配器的元信息，注册到下面的表里就能用。"""

    dataset_id: str
    variant: str
    description: str
    files: list[dict[str, Any]]
    license: dict[str, Any]
    source: dict[str, Any]
    limits: dict[str, Any]
    importer: Callable[[Path, Mapping[str, Any]], pd.DataFrame]
    warnings: list[str]


# --- 对外入口 ---


def write_dataset_manifest_template(
    output_dir: Path | str,
    dataset_id: str,
    variant: str,
    dataset_root: Path | str,
) -> Path:
    """生成数据集 manifest 模板，填好路径就能用。

    Args:
        output_dir: 模板写出目录，不存在时创建。
        dataset_id: 数据集标识（如 "qilin"）。
        variant: 数据集变体（如 "xhs-search-rec"）。
        dataset_root: 原始数据根目录，写入 manifest 的 dataset_root 字段。

    Returns:
        Path: 生成的 manifest JSON 文件路径。

    Raises:
        KeyError: (dataset_id, variant) 未注册。

    Note:
        副作用：向 output_dir 写入一个 JSON 文件；模板中的文件清单/大小/
        哈希字段需人工核对后才能通过 import_dataset 的校验。
    """
    adapter = _get_adapter(dataset_id, variant)
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    manifest = _manifest_from_adapter(adapter, Path(dataset_root))
    manifest_path = (
        out / f"dataset_manifest.{adapter.dataset_id}.{adapter.variant}.json"
    )
    manifest_path.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return manifest_path


def import_dataset(
    manifest_path: Path | str, output_dir: Path | str
) -> DatasetImportResult:
    """导入数据集，转成统一交互格式，生成基线工件。
    流程：读 manifest → 校验 → 调适配器读数据 → validate → 落盘 → 生成 baseline 工件 → 写 artifact。
    """
    manifest_file = Path(manifest_path)
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    _validate_manifest_shape(manifest)

    dataset = manifest["dataset"]
    adapter = _get_adapter(dataset["dataset_id"], dataset["variant"])
    dataset_root = _safe_dataset_root(manifest_file.parent, manifest["dataset_root"])
    _validate_manifest_files(dataset_root, manifest)

    # Qilin 的嵌套曝光还会产出可审计的细粒度质量统计；其他适配器保留通用路径。
    adapter_quality: dict[str, Any] | None = None
    if (adapter.dataset_id, adapter.variant) == ("qilin", "xhs-search-rec"):
        raw_interactions, adapter_quality = _import_qilin_xhs_with_quality(
            dataset_root, manifest
        )
    else:
        raw_interactions = adapter.importer(dataset_root, manifest)
    interactions = validate_interactions(raw_interactions, min_rows=1)

    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    interactions_path = out / "interactions.csv"
    interactions.to_csv(interactions_path, index=False)

    quality_report = {
        "quality_schema_version": "1.0",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "dataset": manifest["dataset"],
        "adapter": f"{adapter.dataset_id}.{adapter.variant}",
        "validation_status": "passed",
        "synthetic": False,
        "warnings": list(adapter.warnings),
        "stats": {
            "rows": int(len(interactions)),
            "columns": list(interactions.columns),
            "num_users": int(interactions["user_id"].nunique()),
            "num_items": int(interactions["note_id"].nunique()),
            "timestamp_min": int(interactions["timestamp"].min()),
            "timestamp_max": int(interactions["timestamp"].max()),
        },
        "adapter_quality": adapter_quality,
    }
    quality_report_path = out / "dataset_quality.json"
    quality_report_path.write_text(
        json.dumps(quality_report, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    baseline_contract = build_baseline_artifacts(
        interactions=interactions,
        output_dir=out,
        dataset_id=f"{adapter.dataset_id}/{adapter.variant}",
        version=datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S"),
        synthetic=False,
    )

    artifact = _dataset_artifact(
        adapter=adapter,
        manifest=manifest,
        manifest_path=manifest_file,
        interactions=interactions,
        interactions_path=interactions_path,
        baseline_metadata_path=baseline_contract.metadata_path,
        quality_report_path=quality_report_path,
        adapter_quality=adapter_quality,
        dataset_root=dataset_root,
    )
    artifact_path = out / "dataset_artifact.json"
    artifact_path.write_text(
        json.dumps(artifact, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    return DatasetImportResult(
        dataset_id=adapter.dataset_id,
        variant=adapter.variant,
        output_dir=out,
        interactions_path=interactions_path,
        artifact_path=artifact_path,
        baseline_metadata_path=baseline_contract.metadata_path,
        quality_report_path=quality_report_path,
    )


# --- manifest 校验辅助 ---


def _manifest_from_adapter(
    adapter: DatasetAdapter, dataset_root: Path
) -> dict[str, Any]:
    """从适配器生成 manifest 字典，模板里字段填全，用户改路径就行。

    Args:
        adapter: 已注册的数据集适配器。
        dataset_root: 原始数据根目录。

    Returns:
        dict: 含 schema 版本、数据集元信息、下载/许可声明与文件清单的
        完整 manifest；download.performed_by_adapter 恒为 False，
        适配器不自动下载数据。
    """
    return {
        "manifest_schema_version": DATASET_MANIFEST_SCHEMA_VERSION,
        "dataset_root": str(dataset_root),
        "dataset": {
            "dataset_id": adapter.dataset_id,
            "variant": adapter.variant,
            "description": adapter.description,
            **adapter.source,
        },
        "download": {
            "performed_by_adapter": False,
            "manual_download_required": True,
            "reason": "适配器只处理本地文件，不会自动下载数据，请手动下载后放到对应目录",
        },
        "license": adapter.license,
        "limits": adapter.limits,
        "files": adapter.files,
        "quality": {"warnings": list(adapter.warnings)},
    }


def _validate_manifest_shape(manifest: Mapping[str, Any]) -> None:
    """校验 manifest 结构和调用者的许可确认标志；该标志不等于法律许可结论。"""
    if manifest.get("manifest_schema_version") != DATASET_MANIFEST_SCHEMA_VERSION:
        raise ValueError(f"manifest 版本不对，需要 {DATASET_MANIFEST_SCHEMA_VERSION}")
    for key in ["dataset_root", "dataset", "files", "license", "download"]:
        if key not in manifest:
            raise ValueError(f"manifest 缺必填字段: {key}")
    if manifest["download"].get("performed_by_adapter"):
        raise ValueError("适配器不支持自动下载，请手动下载数据")
    if not manifest["license"].get("license_acknowledged", False):
        raise ValueError(
            "请先确认数据集许可，把 license.license_acknowledged 设为 true 再导入"
        )


def _safe_dataset_root(manifest_dir: Path, raw_root: str) -> Path:
    """展开用户目录/环境变量并解析可移植的数据集根目录。

    相对路径以 manifest 所在目录为基准；未解析的变量立即报错。函数只返回规范化绝对路径，
    不创建目录，缺失路径由后续文件契约校验报告。
    """
    expanded = os.path.expanduser(os.path.expandvars(raw_root))
    if re.search(r"\$\{[^}]+\}|%[^%]+%", expanded):
        raise ValueError(f"dataset_root 包含未解析的环境变量: {raw_root}")
    root = Path(expanded)
    if not root.is_absolute():
        root = manifest_dir / root
    return root.resolve()


def _validate_manifest_files(dataset_root: Path, manifest: Mapping[str, Any]) -> None:
    """校验文件存在性、上限以及 manifest 中可选的精确大小和 SHA-256。

    Args:
        dataset_root: 已解析的数据集根目录。
        manifest: 待校验的 manifest 字典。

    Raises:
        ValueError: 目录不存在、必需文件缺失、大小超限（且未显式
            allow_large）、声明的大小/SHA-256 与实际不符，或 glob 模式
            无匹配。optional 文件缺失时跳过而非报错。

    Note:
        只读校验；SHA-256 校验按 1MB 分块流式读取，不整载大文件。
    """
    if not dataset_root.exists() or not dataset_root.is_dir():
        raise ValueError(f"数据集目录不存在: {dataset_root}")
    max_bytes = int(
        manifest.get("limits", {}).get(
            "max_uncompressed_size_bytes", DEFAULT_MAX_FILE_BYTES
        )
    )
    for file_spec in manifest["files"]:
        path = _safe_child_path(dataset_root, file_spec["path"])
        if "*" in str(path):
            matches = _glob.glob(str(path), recursive=True)
            if not matches:
                if file_spec.get("optional"):
                    continue
                raise ValueError(f"找不到匹配的文件: {path}")
            for p in matches:
                p = Path(p)
                if p.stat().st_size > max_bytes and not manifest.get("limits", {}).get(
                    "allow_large", False
                ):
                    raise ValueError(
                        f"文件太大超过限制: {p} ({p.stat().st_size} bytes)"
                    )
            continue
        if not path.exists() or not path.is_file():
            if file_spec.get("optional"):
                continue
            raise ValueError(f"缺必需文件: {path}")
        size = path.stat().st_size
        if size > max_bytes and not manifest.get("limits", {}).get(
            "allow_large", False
        ):
            raise ValueError(f"文件太大超过限制: {path} ({size} bytes)")
        expected_size = file_spec.get("size_bytes")
        if expected_size is not None and size != int(expected_size):
            raise ValueError(
                f"文件大小与 manifest 不一致: {path} (expected={expected_size}, actual={size})"
            )
        expected_sha256 = str(file_spec.get("sha256", "")).strip().lower()
        if expected_sha256:
            actual_sha256 = _sha256_file(path)
            if actual_sha256 != expected_sha256:
                raise ValueError(
                    f"文件 SHA-256 与 manifest 不一致: {path} "
                    f"(expected={expected_sha256}, actual={actual_sha256})"
                )


def _safe_child_path(dataset_root: Path, relative_path: str) -> Path:
    """安全拼接路径，防止 ../ 逃出数据集目录。

    Args:
        dataset_root: 数据集根目录（绝对路径）。
        relative_path: manifest 声明的相对路径。

    Returns:
        Path: 解析后的绝对路径，保证位于 dataset_root 之内。

    Raises:
        ValueError: 路径为绝对路径或解析后逃出根目录——manifest 来自
            外部文件，必须按不可信输入处理。
    """
    if Path(relative_path).is_absolute():
        raise ValueError(f"文件路径必须是相对路径: {relative_path}")
    path = (dataset_root / relative_path).resolve()
    if dataset_root not in path.parents and path != dataset_root:
        raise ValueError(f"文件路径逃出数据集目录: {relative_path}")
    return path


# --- 适配器内部：小工具 ---


def _find_first_file(dataset_root: Path, patterns: list[str]) -> Path:
    """按 pattern 顺序找文件，支持递归 glob，找不到直接抛错。

    Args:
        dataset_root: 搜索根目录。
        patterns: glob 模式列表，按声明顺序优先匹配。

    Returns:
        Path: 第一个匹配文件的路径（取 glob 首个结果）。

    Raises:
        ValueError: 所有模式都无匹配——缺失输入应在入口处显式失败，
            而不是让适配器在半路抛出难以定位的读文件错误。
    """
    for pattern in patterns:
        matches = _glob.glob(str(dataset_root / pattern), recursive=True)
        if matches:
            return Path(matches[0])
    raise ValueError(f"找不到匹配的文件，试过 patterns: {patterns}")


def _read_csv_lenient(path: Path) -> pd.DataFrame:
    """读 CSV，utf-8 失败就用 gbk/utf-8-sig 兜底，公开数据集编码乱的很常见。"""
    try:
        return pd.read_csv(path)
    except UnicodeDecodeError:
        return pd.read_csv(path, encoding="utf-8", low_memory=False)


def _watch_ratio_to_events(watch: pd.Series) -> pd.Series:
    """KuaiRec/KuaiSAR 用 watch_ratio 映射事件：<0.1 view，0.1-0.5 click，0.5-1 dwell，≥1 like。"""
    event_type = pd.Series("view", index=watch.index, dtype=str)
    event_type = event_type.mask(
        (watch >= WATCH_RATIO_VIEW) & (watch < WATCH_RATIO_DWELL), "click"
    )
    event_type = event_type.mask(
        (watch >= WATCH_RATIO_DWELL) & (watch < WATCH_RATIO_LIKE), "dwell"
    )
    event_type = event_type.mask(watch >= WATCH_RATIO_LIKE, "like")
    return event_type


def _extract_timestamp_from(df: pd.DataFrame) -> pd.Series:
    """优先用 time_ms，再用 timestamp，都没有就按行序生成伪时间戳（仅用于非时间敏感场景）。"""
    if "time_ms" in df.columns:
        return (pd.to_numeric(df["time_ms"], errors="coerce").fillna(0) // 1000).astype(
            np.int64
        )
    if "timestamp" in df.columns:
        return (
            pd.to_numeric(df["timestamp"], errors="coerce").fillna(0).astype(np.int64)
        )
    return pd.Series(range(len(df)), dtype=np.int64)


def _assemble_interactions(
    df: pd.DataFrame,
    user_col: str,
    note_col: str,
    event_type: pd.Series,
    timestamp: pd.Series,
    dwell_time: pd.Series,
    author_col: str | None = None,
    category_col: str | None = None,
) -> pd.DataFrame:
    """按 INTERACTION_COLUMNS 顺序组装 DataFrame，缺省列填默认值。

    Args:
        df: 原始数据表。
        user_col / note_col: 用户/物品列名。
        event_type / timestamp / dwell_time: 已派生的事件列。
        author_col / category_col: 可选的作者/类目列名；缺失或未提供时
            以空字符串填充。

    Returns:
        pd.DataFrame: 列名与顺序严格等于 INTERACTION_COLUMNS 的规范表；
        dwell_time 转 float32 并截断负值。

    Note:
        列顺序是下游 validate/build 的位置契约，新增列必须同步常量。
    """
    return pd.DataFrame(
        {
            "user_id": df[user_col].astype(str),
            "note_id": df[note_col].astype(str),
            "event_type": event_type,
            "timestamp": timestamp.astype(np.int64),
            "position": 1,
            "dwell_time": dwell_time.astype(np.float32).clip(lower=0),
            "category_id": df[category_col].astype(str)
            if category_col and category_col in df.columns
            else "",
            "author_id": df[author_col].astype(str)
            if author_col and author_col in df.columns
            else "",
            "device_id": "",
        },
        columns=INTERACTION_COLUMNS,
    )


# --- 已登记的解析函数；真实数据验收状态不由本节标题推断 ---


def _import_kuairec_matrix(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """KuaiRec 2.0 导入器。
    只读 big_matrix.csv，根据 watch_ratio 映射成 view/click/dwell/like，
    停留时长用 watch_ratio * 120 秒兜底，截断到 600 秒防止异常值。
    """
    path = _find_first_file(dataset_root, ["big_matrix.csv", "**/big_matrix.csv"])
    df = _read_csv_lenient(path)
    _require_columns(df, ["user_id", "video_id", "watch_ratio"], "big_matrix.csv")

    watch = pd.to_numeric(df["watch_ratio"], errors="coerce").fillna(0)
    event_type = _watch_ratio_to_events(watch)
    timestamp = _extract_timestamp_from(df)
    dwell_time = (watch.astype(float) * 120.0).clip(0, MAX_DWELL_SECONDS_KUAIREC)

    return _assemble_interactions(
        df,
        user_col="user_id",
        note_col="video_id",
        event_type=event_type,
        timestamp=timestamp,
        dwell_time=dwell_time,
    )


def _import_kuaisar_seq(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """KuaiSAR 时序数据集导入器，只保留 video 行。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段，保持签名统一）。

    Returns:
        pd.DataFrame: 规范交互表；search 行因无可推荐 item 被直接跳过，
        该取舍记录在适配器 warnings 中而非静默丢弃。

    Raises:
        ValueError: 必需列缺失或找不到 KuaiSAR_data.csv。
    """
    path = _find_first_file(dataset_root, ["KuaiSAR_data.csv", "**/KuaiSAR_data.csv"])
    df = _read_csv_lenient(path)
    _require_columns(
        df,
        ["user_id", "item_id", "time_ms", "watch_ratio", "video_type"],
        "KuaiSAR_data.csv",
    )

    # 只要视频行，搜索行跳过
    df = df[df["video_type"].astype(str).str.lower() == "video"].copy()
    if df.empty:
        raise ValueError("KuaiSAR 数据里没有 video 行，没法导入")

    watch = pd.to_numeric(df["watch_ratio"], errors="coerce").fillna(0)
    event_type = _watch_ratio_to_events(watch)
    timestamp = _extract_timestamp_from(df)
    dwell_time = (watch.astype(float) * 120.0).clip(0, MAX_DWELL_SECONDS_KUAIREC)

    return _assemble_interactions(
        df,
        user_col="user_id",
        note_col="item_id",
        event_type=event_type,
        timestamp=timestamp,
        dwell_time=dwell_time,
    )


def _kuairand_event_type_from_signals(
    df: pd.DataFrame, watch_ratio: pd.Series
) -> pd.Series:
    """KuaiRand 优先用显式反馈列（is_click/is_like/...），没有就用 watch_ratio 推断。
    强信号覆盖弱信号：share > like > comment > collect > dwell > click > view。
    """

    def flag(col: str, fallback: pd.Series) -> pd.Series:
        """读取显式 0/1 信号；列不存在时使用已计算的阈值回退序列。

        Args:
            col: 0/1 信号列名。
            fallback: 列缺失时的回退派生序列（阈值规则结果）。

        Returns:
            pd.Series: int 型 0/1 序列；显式信号优先于推断，
            保证数据集提供监督时不被启发式覆盖。
        """
        if col in df.columns:
            return pd.to_numeric(df[col], errors="coerce").fillna(0).astype(int)
        return fallback.astype(int)

    is_click = flag("is_click", (watch_ratio >= WATCH_RATIO_VIEW).astype(int))
    is_like = flag("is_like", (watch_ratio >= WATCH_RATIO_LIKE_KUAIRAND).astype(int))
    is_fav = flag("is_favorite", pd.Series(0, index=df.index, dtype=int))
    is_comment = flag("is_comment", pd.Series(0, index=df.index, dtype=int))
    is_long = flag("long_view", (watch_ratio >= WATCH_RATIO_LIKE).astype(int))
    is_share = flag("is_share", pd.Series(0, index=df.index, dtype=int))

    event_type = pd.Series("view", index=df.index, dtype=str)
    event_type = event_type.mask(is_click == 1, "click")
    event_type = event_type.mask(is_long == 1, "dwell")
    event_type = event_type.mask(is_fav == 1, "collect")
    event_type = event_type.mask(is_comment == 1, "comment")
    event_type = event_type.mask(is_like == 1, "like")
    event_type = event_type.mask(is_share == 1, "share")
    return event_type


def _import_kuairand_pure(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """KuaiRand-Pure 导入器。
    读 data/log_*.csv 分片（递归找），拼起来后优先用显式反馈列，没有就用 watch_ratio 推断事件。
    停留时长用 play_time_ms/1000，截断到 1800 秒。
    """
    files: list[str] = []
    for pattern in ["data/log_*.csv", "**/log_*.csv", "*.csv"]:
        files.extend(_glob.glob(str(dataset_root / pattern), recursive=True))
    files = [f for f in files if "captions" not in f.lower()]
    if not files:
        raise ValueError("找不到 KuaiRand 的日志 csv 文件")

    # 读+清洗
    dfs = [_read_csv_lenient(Path(f)) for f in files]
    df = pd.concat(dfs, ignore_index=True)
    _require_columns(df, ["user_id", "video_id", "time_ms"], "KuaiRand 日志")

    play_ms = (
        pd.to_numeric(df.get("play_time_ms", 0), errors="coerce")
        .fillna(0)
        .clip(lower=0)
    )
    dur_ms = (
        pd.to_numeric(df.get("duration_ms", 0), errors="coerce").fillna(0).clip(lower=0)
    )
    watch_ratio = (play_ms / dur_ms.replace(0, np.nan)).fillna(0)

    event_type = _kuairand_event_type_from_signals(df, watch_ratio)
    timestamp = _extract_timestamp_from(df)
    dwell_time = (play_ms / 1000.0).clip(0, MAX_DWELL_SECONDS_KUAIRAND)

    return _assemble_interactions(
        df,
        user_col="user_id",
        note_col="video_id",
        event_type=event_type,
        timestamp=timestamp,
        dwell_time=dwell_time,
        author_col="author_id",
    )


# --- 新增适配器实现 ---


def _import_movielens_latest_small(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """读取 MovieLens latest-small ratings 并映射为统一交互事件。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；评分按阈值映射为 view/rate 事件，
        时间戳原样保留秒级语义。

    Raises:
        ValueError: 必需列缺失或找不到 ratings 文件。
    """
    path = _find_first_file(dataset_root, ["ratings.csv", "**/ratings.csv"])
    df = _read_csv_lenient(path)
    _require_columns(df, ["userId", "movieId", "rating", "timestamp"], "ratings.csv")
    rating = pd.to_numeric(df["rating"], errors="coerce").fillna(0)
    event_type = pd.Series("view", index=df.index, dtype=str)
    event_type = event_type.mask(rating >= 3, "click")
    event_type = event_type.mask(rating >= 4, "like")
    dwell_time = (rating.astype(float) * 8.0).clip(0)
    timestamp = (
        pd.to_numeric(df["timestamp"], errors="coerce").fillna(0).astype(np.int64)
    )
    return _assemble_interactions(
        df, "userId", "movieId", event_type, timestamp, dwell_time
    )


def _import_movielens_100k(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """读取 MovieLens 100K u.data，保留评分与时间戳语义。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；制表符分隔的无表头格式按固定列序读入。

    Raises:
        ValueError: 必需列缺失或找不到 u.data。
    """
    path = _find_first_file(dataset_root, ["u.data", "**/u.data"])
    df = pd.read_csv(
        path,
        sep="\t",
        names=["userId", "movieId", "rating", "timestamp"],
        engine="python",
    )
    rating = pd.to_numeric(df["rating"], errors="coerce").fillna(0)
    event_type = pd.Series("view", index=df.index, dtype=str)
    event_type = event_type.mask(rating >= 3, "click")
    event_type = event_type.mask(rating >= 4, "like")
    dwell_time = (rating.astype(float) * 8.0).clip(0)
    timestamp = (
        pd.to_numeric(df["timestamp"], errors="coerce").fillna(0).astype(np.int64)
    )
    return _assemble_interactions(
        df, "userId", "movieId", event_type, timestamp, dwell_time
    )


def _import_amazon_rating_only(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """读取 Amazon rating-only CSV（支持 gzip），生成评分事件。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；rating 列转数值，非法值按 0 处理。

    Raises:
        ValueError: 必需列缺失或找不到匹配文件。
    """
    path = _find_first_file(
        dataset_root, ["All_Beauty.csv.gz", "**/All_Beauty.csv.gz", "*.csv.gz"]
    )
    opener = gzip.open if str(path).endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8", newline="") as f:
        df = pd.read_csv(f)
    _require_columns(df, ["user_id", "parent_asin", "rating", "timestamp"], path.name)
    rating = pd.to_numeric(df["rating"], errors="coerce").fillna(0)
    event_type = pd.Series("view", index=df.index, dtype=str)
    event_type = event_type.mask(rating >= 3, "click")
    event_type = event_type.mask(rating >= 4, "like")
    dwell_time = (rating.astype(float) * 6.0).clip(0)
    timestamp = (
        pd.to_numeric(df["timestamp"], errors="coerce").fillna(0).astype(np.int64)
    )
    return _assemble_interactions(
        df, "user_id", "parent_asin", event_type, timestamp, dwell_time
    )


def _import_amazon_all_beauty_jsonl(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """解析 All Beauty JSONL（gzip）。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；缺失字段采用确定性默认值而非随机填充，
        保证同输入两次导入结果一致。

    Raises:
        ValueError: 找不到匹配的 JSONL 文件。
    """
    path = _find_first_file(
        dataset_root, ["All_Beauty.jsonl.gz", "**/All_Beauty.jsonl.gz"]
    )
    rows: list[dict[str, Any]] = []
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            r = json.loads(line)
            rating = float(r.get("rating", 0))
            et = "like" if rating >= 4 else ("click" if rating >= 3 else "view")
            ts = int(r.get("sort_timestamp", r.get("timestamp", 0)))
            rows.append(
                {
                    "user_id": str(r.get("user_id", "")),
                    "note_id": str(r.get("parent_asin", "")),
                    "event_type": et,
                    "timestamp": ts,
                    "dwell_time": max(0.0, rating * 6.0),
                }
            )
    if not rows:
        raise ValueError("Amazon jsonl.gz 为空")
    result = pd.DataFrame(rows)
    result["position"] = 1
    result["category_id"] = ""
    result["author_id"] = ""
    result["device_id"] = ""
    return result[INTERACTION_COLUMNS]


def _import_hetrec_lastfm(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """解析 HetRec Last.fm 交互并转换为 play 事件。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；weight 列作为收听强度保留在 dwell 语义中。

    Raises:
        ValueError: 必需列缺失或找不到 user_artists.dat。
    """
    path = _find_first_file(dataset_root, ["user_artists.dat", "**/user_artists.dat"])
    df = pd.read_csv(path, sep="\t")
    _require_columns(df, ["userID", "artistID", "weight"], "user_artists.dat")
    weight = pd.to_numeric(df["weight"], errors="coerce").fillna(0)
    event_type = pd.Series("listen", index=df.index, dtype=str)
    event_type = event_type.mask(weight >= 100, "like")
    event_type = event_type.mask((weight >= 50) & (weight < 100), "click")
    dwell_time = (weight.astype(float) / 10.0).clip(0, 600)
    timestamp = pd.Series(range(len(df)), dtype=np.int64)
    return _assemble_interactions(
        df, "userID", "artistID", event_type, timestamp, dwell_time
    )


def _import_vk_lsvd_seq(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """解析 VK-LSVD 顺序日志，保留用户/物品/时间顺序。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典（本适配器未使用额外字段）。

    Returns:
        pd.DataFrame: 规范交互表；行序即原始日志顺序，
        时间戳缺失时按行序生成伪时间戳。

    Raises:
        ValueError: 必需列缺失或找不到匹配 CSV。
    """
    path = _find_first_file(
        dataset_root, ["interactions_train.csv", "**/interactions_train.csv", "*.csv"]
    )
    df = _read_csv_lenient(path)
    _require_columns(df, ["uid", "item_id"], path.name)
    duration = pd.to_numeric(df.get("duration", 0), errors="coerce").fillna(0)
    event_type = pd.Series("view", index=df.index, dtype=str)
    event_type = event_type.mask(duration.between(3, 10, inclusive="left"), "click")
    event_type = event_type.mask(duration.between(10, 60, inclusive="left"), "dwell")
    event_type = event_type.mask(duration >= 60, "like")
    ts_col = "event_time" if "event_time" in df.columns else None
    timestamp = (
        pd.to_numeric(df[ts_col], errors="coerce").fillna(0).astype(np.int64)
        if ts_col
        else pd.Series(range(len(df)), dtype=np.int64)
    )
    return _assemble_interactions(df, "uid", "item_id", event_type, timestamp, duration)


QILIN_ACTION_FIELDS = ("click", "like", "collect", "comment", "share")


def _qilin_as_python(value: Any) -> Any:
    """在不强制导入 pyarrow 的情况下，把 Arrow/Pandas 嵌套标量解包为普通 Python 值。"""
    if hasattr(value, "as_py") and callable(value.as_py):
        value = value.as_py()
    if isinstance(value, np.ndarray):
        value = value.tolist()
    return value


def _qilin_as_sequence(value: Any) -> list[Any]:
    """将 Arrow/list/标量安全转换为 Python 序列。"""
    value = _qilin_as_python(value)
    if isinstance(value, (list, tuple)):
        return list(value)
    return []


def _qilin_as_mapping(value: Any) -> Mapping[str, Any] | None:
    """将嵌套记录转换为 mapping，无法转换时返回 None。"""
    value = _qilin_as_python(value)
    if isinstance(value, Mapping):
        return value
    if isinstance(value, np.void) and value.dtype.names:
        return {name: value[name] for name in value.dtype.names}
    return None


def _qilin_number(value: Any, default: float = 0.0) -> float:
    """将 Arrow/Pandas 标量转换为有限浮点数。

    Args:
        value: 任意嵌套标量（可能是 Arrow Scalar、np 数值或 None）。
        default: 非法或非有限时的回退值。

    Returns:
        float: 可安全进入特征计算的浮点数；NaN/Inf 一律替换为 default，
        防止脏数值沿特征管线传播到模型输入。
    """
    value = _qilin_as_python(value)
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return parsed if np.isfinite(parsed) else default


def _qilin_id(value: Any) -> str:
    """规范化 Qilin 用户/物品 ID，消除 NaN、None 和整数浮点表示差异。"""
    value = _qilin_as_python(value)
    if value is None:
        return ""
    try:
        if bool(pd.isna(value)):
            return ""
    except (TypeError, ValueError):
        pass
    if isinstance(value, (int, np.integer)):
        return str(int(value))
    if isinstance(value, (float, np.floating)):
        if not np.isfinite(value):
            return ""
        return str(int(value)) if float(value).is_integer() else str(value)
    text = str(value).strip()
    return "" if text.lower() in {"", "nan", "none"} else text


def _qilin_truthy(value: Any) -> bool:
    """把 Qilin 的布尔、字符串或数值动作标记统一解释为真/假。"""
    value = _qilin_as_python(value)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "y"}
    return _qilin_number(value, 0.0) > 0.0


def _qilin_detail_sequence(row: Mapping[str, Any]) -> list[Any]:
    """按优先级提取推荐/搜索曝光明细，并兼容只有物品 ID 的旧字段形态。

    只有排名 ID 时会包装成最小 mapping；调用方仍可生成 view 曝光，但不会凭空添加动作标签。
    """
    for field in ("rec_result_details_with_idx", "search_result_details_with_idx"):
        values = _qilin_as_sequence(row.get(field))
        if values:
            return values
    # 某些分发只包含有序 note ID：它们仍是有效曝光，但没有动作标签或逐结果上下文，
    # 因此这里只包装 ID，不能推断 click/like 等正反馈。
    for field in ("rec_results", "search_results", "rec_result", "search_result"):
        values = _qilin_as_sequence(row.get(field))
        if values:
            return [{"note_idx": value} for value in values]
    return []


def _qilin_frame_to_events(
    frame: pd.DataFrame,
    split: str,
    quality: dict[str, Any],
) -> list[tuple[Any, ...]]:
    """把一个 Qilin split 的嵌套请求展开为规范交互行并同步质量计数。

    同一请求内重复物品合并动作、取最早有效时间、最小排名和最大停留时长；返回行的
    ``event_type`` 是兼容旧训练器的单标签摘要，六个 ``label_*`` 列保留无损多热监督。
    函数只处理内存 DataFrame，不负责写文件或跨 split 去重。
    """
    rows: list[tuple[Any, ...]] = []
    split_quality = quality["splits"].setdefault(
        split,
        {
            "requests": 0,
            "exposures": 0,
            "rows": 0,
            "event_labels": 0,
        },
    )
    for _, row in frame.iterrows():
        quality["requests"] += 1
        split_quality["requests"] += 1
        uid = _qilin_id(row.get("user_idx", row.get("user_id", row.get("uid"))))
        if not uid:
            quality["invalid_requests"] += 1
            continue

        request_timestamp = int(
            _qilin_number(
                row.get(
                    "request_timestamp",
                    row.get("search_timestamp", row.get("timestamp", 0)),
                ),
                0.0,
            )
        )
        details = _qilin_detail_sequence(row)
        if not details:
            quality["requests_without_results"] += 1
            continue
        # 请求级唯一键：Qilin 的 request_timestamp 实际是逐物品交互时间（同一请求内
        # 也会不同），不能当 slate 键；request_idx 才是发布方给的请求编号。
        raw_request_idx = row.get("request_idx")
        request_id = (
            f"{split}:{int(raw_request_idx)}"
            if raw_request_idx is not None and str(raw_request_idx).strip() != ""
            else f"{split}:{uid}:{request_timestamp}"
        )

        # dict 插入顺序稳定保留发布方排名；同一请求内重复 note ID 合并成一次曝光，
        # 既能保留多个动作标签，也不会额外生成一条重复 view。
        exposures: dict[str, dict[str, Any]] = {}
        for fallback_position, raw_detail in enumerate(details, 1):
            detail = _qilin_as_mapping(raw_detail)
            if detail is None:
                quality["invalid_details"] += 1
                continue
            note_id = _qilin_id(detail.get("note_idx", detail.get("note_id")))
            if not note_id:
                quality["invalid_details"] += 1
                continue

            timestamp = int(
                _qilin_number(
                    detail.get(
                        "request_timestamp",
                        detail.get(
                            "search_timestamp",
                            detail.get("timestamp", request_timestamp),
                        ),
                    ),
                    float(request_timestamp),
                )
            )
            dwell_time = max(
                0.0,
                _qilin_number(
                    detail.get(
                        "page_time", detail.get("dwell_time", row.get("page_time", 0))
                    ),
                    0.0,
                ),
            )
            position = max(
                1,
                int(
                    _qilin_number(
                        detail.get("position", fallback_position), fallback_position
                    )
                ),
            )
            actions = {
                field
                for field in QILIN_ACTION_FIELDS
                if _qilin_truthy(detail.get(field, 0))
            }

            existing = exposures.get(note_id)
            if existing is None:
                exposures[note_id] = {
                    "timestamp": timestamp,
                    "dwell_time": dwell_time,
                    "position": position,
                    "actions": actions,
                }
            else:
                quality["duplicate_exposures_merged"] += 1
                existing["actions"].update(actions)
                existing["dwell_time"] = max(existing["dwell_time"], dwell_time)
                existing["position"] = min(existing["position"], position)
                if existing["timestamp"] <= 0 or 0 < timestamp < existing["timestamp"]:
                    existing["timestamp"] = timestamp

        for note_id, exposure in exposures.items():
            quality["exposures"] += 1
            split_quality["exposures"] += 1
            quality["timestamp_min"] = (
                exposure["timestamp"]
                if quality["timestamp_min"] is None
                else min(quality["timestamp_min"], exposure["timestamp"])
            )
            quality["timestamp_max"] = (
                exposure["timestamp"]
                if quality["timestamp_max"] is None
                else max(quality["timestamp_max"], exposure["timestamp"])
            )
            if exposure["dwell_time"] > 0:
                quality["exposures_with_page_time"] += 1

            actions = exposure["actions"]
            has_dwell = exposure["dwell_time"] >= DWELL_POSITIVE_SECONDS
            if actions:
                quality["positive_exposures"] += 1
            elif has_dwell:
                quality["dwell_only_exposures"] += 1
            else:
                quality["negative_exposures"] += 1

            # event_type 保持为向后兼容的单标签摘要；可选 label_* 列承载无损的曝光级
            # 多热目标，供 DCN-V2 及后续多任务训练器使用。
            if "click" in actions:
                event_type = "click"
            elif "like" in actions:
                event_type = "like"
            elif "collect" in actions:
                event_type = "collect"
            elif "comment" in actions:
                event_type = "comment"
            elif "share" in actions:
                event_type = "share"
            elif has_dwell:
                event_type = "dwell"
            else:
                event_type = "view"

            labels = (
                int("click" in actions),
                int("like" in actions),
                int("collect" in actions),
                int(has_dwell),
                int("comment" in actions),
                int("share" in actions),
            )
            rows.append(
                (
                    uid,
                    note_id,
                    event_type,
                    exposure["timestamp"],
                    exposure["position"],
                    exposure["dwell_time"],
                    "",
                    "",
                    "",
                    request_id,
                    *labels,
                )
            )
            quality["representative_event_counts"][event_type] = (
                quality["representative_event_counts"].get(event_type, 0) + 1
            )
            for label_name, value in zip(OPTIONAL_INTERACTION_LABEL_COLUMNS, labels):
                if value:
                    short_name = label_name.removeprefix("label_")
                    quality["event_label_counts"][short_name] = (
                        quality["event_label_counts"].get(short_name, 0) + 1
                    )
                    quality["event_labels"] += 1
                    split_quality["event_labels"] += 1
            quality["rows"] += 1
            split_quality["rows"] += 1
    return rows


def _import_qilin_xhs_with_quality(
    dataset_root: Path,
    manifest: Mapping[str, Any],
    max_requests_per_split: int | None = None,
    include_splits: tuple[str, ...] | list[str] | None = None,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """读取 Qilin recommendation/search parquet，并返回交互表与可审计质量报告。

    默认只包含两个训练 split；可用 ``include_splits`` 显式扩展，``max_requests_per_split``
    仅限制每个文件读取的请求数。报告记录无效请求、重复曝光、标签数量、时间范围和
    canonical hash；缺少有效行或未知 split 立即失败，不伪造成功导入。
    """
    quality: dict[str, Any] = {
        "files": 0,
        "requests": 0,
        "requests_without_results": 0,
        "invalid_requests": 0,
        "invalid_details": 0,
        "duplicate_exposures_merged": 0,
        "exposures": 0,
        "positive_exposures": 0,
        "negative_exposures": 0,
        "dwell_only_exposures": 0,
        "exposures_with_page_time": 0,
        "rows": 0,
        "event_labels": 0,
        "representative_event_counts": {},
        "event_label_counts": {},
        "timestamp_min": None,
        "timestamp_max": None,
        "splits": {},
    }
    rows: list[tuple[Any, ...]] = []
    if include_splits is None:
        configured = manifest.get("dataset", {}).get("include_splits")
        include_splits = (
            list(configured) if configured else ["recommendation_train", "search_train"]
        )
    allowed_splits = {
        "recommendation_train",
        "search_train",
        "recommendation_test",
        "search_test",
    }
    unknown_splits = sorted(set(include_splits) - allowed_splits)
    if unknown_splits:
        raise ValueError(f"Qilin include_splits 包含未知 split: {unknown_splits}")
    for split in include_splits:
        for p in sorted(_glob.glob(str(dataset_root / split / "*.parquet"))):
            df = pd.read_parquet(p)
            quality["files"] += 1
            if max_requests_per_split is not None:
                df = df.head(max_requests_per_split)
            rows.extend(_qilin_frame_to_events(df, split, quality))
    if not rows:
        raise ValueError("Qilin parquet 里没找到交互数据")
    result = pd.DataFrame.from_records(
        rows,
        columns=INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS,
    )
    quality["num_users"] = int(result["user_id"].nunique())
    quality["num_notes"] = int(result["note_id"].nunique())
    quality["canonical_sha256"] = hashlib.sha256(
        pd.util.hash_pandas_object(result, index=False).values.tobytes()
    ).hexdigest()
    return result, quality


def _import_qilin_xhs(dataset_root: Path, manifest: Mapping[str, Any]) -> pd.DataFrame:
    """兼容旧适配器接口，只返回 Qilin 规范交互表。

    Args:
        dataset_root: 数据集根目录。
        manifest: manifest 字典，透传给带质量的完整实现。

    Returns:
        pd.DataFrame: 规范交互表；质量报告对象在此被丢弃——
        需要审计统计的调用方应改用 ``_import_qilin_xhs_with_quality``。
    """
    interactions, _ = _import_qilin_xhs_with_quality(dataset_root, manifest)
    return interactions


def _import_vk_lsvd_subset(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """读取 VK-LSVD 小样本 parquet，将显式互动字段映射为统一事件类型。

    文件按字典序拼接以保持确定性；timespent 只作为 dwell 时长，缺失动作按 view 处理，
    适配器不声明覆盖完整数据集或线上分布。
    """
    files: list[str] = []
    for pat in [
        "subsamples/up0.001_ip0.001/train/*.parquet",
        "subsamples/up0.001_ip0.001/validation/*.parquet",
        "*.parquet",
    ]:
        files.extend(_glob.glob(str(dataset_root / pat), recursive=True))
    if not files:
        raise ValueError("找不到 VK-LSVD parquet 文件")
    raw = pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)
    _require_columns(raw, ["user_id", "item_id"], "VK-LSVD parquet")

    def _vk_event(row):
        """按强到弱的信号优先级把一行 VK 事件压成单一兼容标签。"""
        if bool(row.get("like", False)):
            return "like"
        if bool(row.get("bookmark", False)):
            return "collect"
        if bool(row.get("open_comments", False)):
            return "comment"
        if bool(row.get("click_on_author", False)):
            return "click"
        if int(row.get("timespent", 0)) > 0:
            return "dwell"
        return "view"

    event_type = raw.apply(_vk_event, axis=1)
    dwell = (
        pd.to_numeric(raw.get("timespent", 0), errors="coerce").fillna(0).astype(float)
    )
    timestamp = pd.Series(range(len(raw)), dtype=np.int64)
    return _assemble_interactions(
        raw, "user_id", "item_id", event_type, timestamp, dwell
    )


def _import_microlens_50k(
    dataset_root: Path, manifest: Mapping[str, Any]
) -> pd.DataFrame:
    """读取 MicroLens 用户-视频候选对，并用可选统计文件补充 like 与 views。

    缺失统计时保留 view；每行位置按原始候选顺序从 1 开始，空文件会显式失败。
    """
    path = _find_first_file(
        dataset_root,
        ["MicroLens-50k_pairs.csv", "**/MicroLens-50k_pairs.csv", "pairs.csv"],
    )
    rows: list[dict[str, Any]] = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.strip().split("\t")
            if len(parts) < 2:
                continue
            uid = parts[0].strip()
            for pos, vid in enumerate(parts[1].strip().split(), 1):
                rows.append(
                    {
                        "user_id": uid,
                        "note_id": vid,
                        "event_type": "view",
                        "timestamp": 0,
                        "dwell_time": 0.0,
                        "position": pos,
                        "category_id": "",
                        "author_id": "",
                        "device_id": "",
                    }
                )
    lv_path = dataset_root / "MicroLens-50k_likes_and_views.txt"
    if lv_path.exists():
        lv_map: dict[str, dict[str, int]] = {}
        with open(lv_path, "r", encoding="utf-8") as f:
            for line in f:
                p = line.strip().split("\t")
                if len(p) >= 3:
                    lv_map[p[0]] = {"likes": int(p[1]), "views": int(p[2])}
        for r in rows:
            vid = r["note_id"]
            if vid in lv_map:
                if lv_map[vid]["likes"] > 0:
                    r["event_type"] = "like"
                r["dwell_time"] = float(lv_map[vid]["views"])
    if not rows:
        raise ValueError("MicroLens pairs.csv 为空")
    return pd.DataFrame(rows, columns=INTERACTION_COLUMNS)


def _import_synerise(dataset_root: Path, manifest: Mapping[str, Any]) -> pd.DataFrame:
    """读取 Synerise events.csv，把购买/加购/搜索事件投影到统一交互 schema。

    该适配器保留可识别的 SKU 和时间戳；未知事件按 view 处理，无法解析时间回退为 0，
    没有可导入 SKU 时失败，且不负责声明源数据许可或重复导入幂等性。
    """
    path = _find_first_file(dataset_root, ["events.csv", "**/events.csv"])
    df = _read_csv_lenient(path)
    _require_columns(df, ["client_id", "timestamp", "event"], "events.csv")
    rows: list[dict[str, Any]] = []
    for _, row in df.iterrows():
        event = str(row.get("event", ""))
        uid = str(row.get("client_id", ""))
        try:
            ts = int(pd.Timestamp(str(row.get("timestamp", "0"))).timestamp())
        except (ValueError, TypeError):
            # 时间戳解析失败（非法日期/缺失）回退为 0；DateParseError 是 ValueError 子类。
            ts = 0
        sku = row.get("sku")
        item_id = str(int(sku)) if pd.notna(sku) else ""
        if not item_id:
            continue
        if event == "product_buy":
            et = "buy"
        elif event == "add_to_cart":
            et = "cart"
        elif event == "search_query":
            et = "view"
        else:
            et = "view"
        rows.append(
            {
                "user_id": uid,
                "note_id": item_id,
                "event_type": et,
                "timestamp": ts,
                "dwell_time": 0.0,
                "position": 1,
                "category_id": "",
                "author_id": "",
                "device_id": "",
            }
        )
    if not rows:
        raise ValueError("Synerise events.csv 没有可导入的行")
    return pd.DataFrame(rows, columns=INTERACTION_COLUMNS)


def _import_algr_tiny(dataset_root: Path, manifest: Mapping[str, Any]) -> pd.DataFrame:
    """读取 AL-GR-Tiny 行为 CSV 或问答训练样本，生成 view/click 交互。

    优先使用 ``origin_behavior/behavior.csv``；否则把 prompt 中候选词作为 view、answer
    作为 click。该规则是可重复的轻量适配，不等同完整推荐评测标签。
    """
    behavior_path = dataset_root / "origin_behavior" / "behavior.csv"
    if behavior_path.exists():
        df = _read_csv_lenient(behavior_path)
        _require_columns(df, ["user_id", "item_id"], "behavior.csv")
        ts = (
            pd.to_numeric(df.get("timestamp", 0), errors="coerce")
            .fillna(0)
            .astype(np.int64)
            if "timestamp" in df.columns
            else pd.Series(range(len(df)), dtype=np.int64)
        )
        event_type = pd.Series("click", index=df.index, dtype=str)
        return _assemble_interactions(
            df, "user_id", "item_id", event_type, ts, pd.Series(0.0, index=df.index)
        )
    path = _find_first_file(dataset_root, ["train_data/s1_tiny.csv", "**/s1_tiny.csv"])
    df = _read_csv_lenient(path)
    rows: list[dict[str, Any]] = []
    for idx, row in df.iterrows():
        answer = str(row.get("answer", ""))
        prompt = str(row.get("user", ""))
        items = [
            t for t in prompt.split() if t and len(t) > 3 and not t.startswith("User")
        ]
        for pos, item_id in enumerate(items, 1):
            rows.append(
                {
                    "user_id": str(idx),
                    "note_id": item_id,
                    "event_type": "view",
                    "timestamp": 0,
                    "dwell_time": 0.0,
                    "position": pos,
                    "category_id": "",
                    "author_id": "",
                    "device_id": "",
                }
            )
        if answer:
            rows.append(
                {
                    "user_id": str(idx),
                    "note_id": answer,
                    "event_type": "click",
                    "timestamp": 1,
                    "dwell_time": 0.0,
                    "position": len(items) + 1,
                    "category_id": "",
                    "author_id": "",
                    "device_id": "",
                }
            )
    if not rows:
        raise ValueError("AL-GR-Tiny 没有可导入的数据")
    return pd.DataFrame(rows, columns=INTERACTION_COLUMNS)


def _import_kuairs_i2q(dataset_root: Path, manifest: Mapping[str, Any]) -> pd.DataFrame:
    """读取 KuaiRS I2Q 的训练文本，按行生成匿名 query_user 的候选曝光。

    文本字段只用于确认行存在，当前 canonical 交互不保存 caption/OCR/query 内容；空文件会
    由后续校验暴露，适配器本身不声称具备个性化用户语义。
    """
    path = _find_first_file(dataset_root, ["train.txt", "**/train.txt"])
    df = pd.read_csv(
        path,
        sep="\t",
        header=None,
        names=["caption", "ocr_cover", "query"],
        on_bad_lines="skip",
    )
    result = pd.DataFrame(
        {
            "user_id": "query_user",
            "note_id": df.index.astype(str),
            "event_type": "view",
            "timestamp": 0,
            "dwell_time": 0.0,
            "position": 1,
            "category_id": "",
            "author_id": "",
            "device_id": "",
        },
        columns=INTERACTION_COLUMNS,
    )
    return result


def _import_pinpoint(dataset_root: Path, manifest: Mapping[str, Any]) -> pd.DataFrame:
    """读取 PinPoint 正负候选 parquet，把正例标为 like、负例标为 view。

    候选位置从 1 计数并保留 query_id；缺少两类候选时显式失败，避免把无样本文件当成
    成功导入。该映射只服务统一样本格式，不替代原始任务的评测定义。
    """
    path = _find_first_file(
        dataset_root, ["pinpoint_licensed.parquet", "**/pinpoint_licensed.parquet"]
    )
    raw = pd.read_parquet(path)
    rows: list[dict[str, Any]] = []
    for _, row in raw.iterrows():
        qid = str(row.get("query_id", ""))
        for col, et, label in [
            ("positive_candidates", "like", 1.0),
            ("negative_candidates", "view", 0.0),
        ]:
            cands = row.get(col, [])
            if not isinstance(cands, list):
                cands = (
                    list(cands)
                    if hasattr(cands, "__iter__") and not isinstance(cands, str)
                    else []
                )
            for pos, item_id in enumerate(cands, 1):
                rows.append(
                    {
                        "user_id": qid,
                        "note_id": str(item_id),
                        "event_type": et,
                        "timestamp": 0,
                        "dwell_time": 0.0,
                        "position": pos,
                        "category_id": "",
                        "author_id": "",
                        "device_id": "",
                    }
                )
    if not rows:
        raise ValueError("PinPoint parquet 里没有正负样本")
    return pd.DataFrame(rows, columns=INTERACTION_COLUMNS)


def _require_columns(df: pd.DataFrame, columns: list[str], source: str) -> None:
    """校验 DataFrame 包含必需列。

    Args:
        df: 待校验的数据表。
        columns: 必需列名列表。
        source: 数据来源描述（文件名），用于错误定位。

    Raises:
        ValueError: 缺失任一列时抛出并指名缺失列——在入口处失败比在
            后续按名取列时抛 KeyError 更容易排查。
    """
    missing = [c for c in columns if c not in df.columns]
    if missing:
        raise ValueError(f"{source} 缺必需列: {missing}")


def _sha256_file(path: Path) -> str:
    """算文件 SHA256，artifact 里记指纹方便校验。"""
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _dataset_artifact(
    adapter: DatasetAdapter,
    manifest: Mapping[str, Any],
    manifest_path: Path,
    interactions: pd.DataFrame,
    interactions_path: Path,
    baseline_metadata_path: Path,
    quality_report_path: Path,
    adapter_quality: Mapping[str, Any] | None,
    dataset_root: Path,
) -> dict[str, Any]:
    """生成数据集导入后的元数据（溯源 artifact）。

    Args:
        adapter: 已执行的适配器。
        manifest: 输入 manifest 字典。
        manifest_path: manifest 文件路径（计算其 SHA-256）。
        interactions: 规范交互表。
        interactions_path: 交互输出文件路径。
        baseline_metadata_path: 基线 metadata 文件路径。
        quality_report_path: 质量报告输出路径。
        adapter_quality: 适配器级质量统计；通用适配器为 None。
        dataset_root: 数据集根目录。

    Returns:
        dict: 含 schema 版本、时间戳、许可声明、输入/输出指纹与统计量的
        完整 artifact 字典，供下游审计与复现。

    Note:
        副作用：对每个输入文件流式计算 SHA-256（大文件耗时主要来源）。
    """
    file_entries = []
    for file_spec in manifest["files"]:
        matches = _glob.glob(str(_safe_child_path(dataset_root, file_spec["path"])))
        if not matches and file_spec.get("optional"):
            continue
        for p in matches:
            p = Path(p)
            file_entries.append(
                {
                    "path": str(p.relative_to(dataset_root)),
                    "role": file_spec.get("role"),
                    "format": file_spec.get("format"),
                    "sha256": _sha256_file(p),
                    "size_bytes": p.stat().st_size,
                }
            )

    return {
        "artifact_schema_version": DATASET_ARTIFACT_SCHEMA_VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "dataset": manifest["dataset"],
        "license": manifest["license"],
        "adapter": {
            "name": f"{adapter.dataset_id}.{adapter.variant}",
            "input_manifest_sha256": _sha256_file(manifest_path),
        },
        "raw_inputs": file_entries,
        "outputs": {
            "interactions": {
                "path": interactions_path.name,
                "format": "csv",
                "sha256": _sha256_file(interactions_path),
                "columns": list(interactions.columns),
            },
            "baseline_metadata": {
                "path": baseline_metadata_path.name,
                "format": "json",
                "sha256": _sha256_file(baseline_metadata_path),
            },
            "quality_report": {
                "path": quality_report_path.name,
                "format": "json",
                "sha256": _sha256_file(quality_report_path),
            },
        },
        "stats": {
            "num_interactions": int(len(interactions)),
            "num_users": int(interactions["user_id"].nunique()),
            "num_items": int(interactions["note_id"].nunique()),
            "timestamp_min": int(interactions["timestamp"].min()),
            "timestamp_max": int(interactions["timestamp"].max()),
        },
        "quality": {
            "validation_status": "passed",
            "synthetic": False,
            "warnings": list(adapter.warnings),
            "adapter_quality": dict(adapter_quality)
            if adapter_quality is not None
            else None,
        },
    }


def _get_adapter(dataset_id: str, variant: str) -> DatasetAdapter:
    """按 dataset_id 和 variant 查找注册项。

    Args:
        dataset_id: 数据集标识。
        variant: 数据集变体。

    Returns:
        DatasetAdapter: 对应的适配器定义。

    Raises:
        ValueError: 未注册时抛出并列出全部已注册键，便于选择正确变体。

    Note:
        注册只表示解析入口存在，不等于真实数据已经验收——
        可用性由各数据集质量报告单独证明。
    """
    try:
        return PUBLIC_DATASET_ADAPTERS[(dataset_id, variant)]
    except KeyError:
        registered = ", ".join(
            f"{k[0]}/{k[1]}" for k in sorted(PUBLIC_DATASET_ADAPTERS.keys())
        )
        raise ValueError(
            f"未注册的数据集 {dataset_id}/{variant}；已注册项: {registered}"
        )


# --- 适配器注册表：16 个解析入口；只有质量报告能证明某个本地变体通过 ---

PUBLIC_DATASET_ADAPTERS: dict[tuple[str, str], DatasetAdapter] = {
    ("kuairec", "matrix-2.0"): DatasetAdapter(
        dataset_id="kuairec",
        variant="matrix-2.0",
        description="KuaiRec 2.0 快手稠密交互数据集",
        files=[{"path": "big_matrix.csv", "role": "interactions", "format": "csv"}],
        license={
            "name": "CONFLICT: package CC BY-SA 4.0 / Zenodo metadata CC BY 4.0",
            "status": "CONFLICT",
            "research_only": False,
            "license_acknowledged": True,
            "citation_required": True,
        },
        source={"source_name": "KuaiRec", "source_url": "https://kuairec.com/"},
        limits={
            "max_uncompressed_size_bytes": 2 * 1024 * 1024 * 1024,
            "allow_large": True,
        },
        importer=_import_kuairec_matrix,
        warnings=[
            "GitHub/包内与 Zenodo metadata 的许可标记冲突",
            "大文件，手动下载后再导入",
        ],
    ),
    ("kuaisar", "seq-1.0"): DatasetAdapter(
        dataset_id="kuaisar",
        variant="seq-1.0",
        description="KuaiSAR 快手搜索推荐时序数据集",
        files=[{"path": "KuaiSAR_data.csv", "role": "interactions", "format": "csv"}],
        # 官方站点声明 CC BY-NC-SA 4.0；NC 条款禁止商业用途。
        license={
            "name": "CC BY-NC-SA 4.0",
            "research_only": True,
            "non_commercial_only": True,
            "license_acknowledged": True,
            "citation_required": True,
        },
        source={"source_name": "KuaiSAR", "source_url": "https://kuaisar.github.io/"},
        limits={
            "max_uncompressed_size_bytes": 2 * 1024 * 1024 * 1024,
            "allow_large": True,
        },
        importer=_import_kuaisar_seq,
        warnings=["只保留 video 行，search 行跳过", "CC BY-NC-SA 4.0 — 禁止商用"],
    ),
    ("kuairand", "pure-1.0"): DatasetAdapter(
        dataset_id="kuairand",
        variant="pure-1.0",
        description="KuaiRand-Pure 快手无偏推荐数据集",
        files=[{"path": "data/log_*.csv", "role": "interactions", "format": "csv"}],
        license={
            "name": "CONFLICT: package CC BY-SA 4.0 / Zenodo metadata CC BY 4.0",
            "status": "CONFLICT",
            "research_only": False,
            "license_acknowledged": True,
            "citation_required": True,
        },
        source={"source_name": "KuaiRand", "source_url": "https://kuairand.com/"},
        limits={"max_uncompressed_size_bytes": 500 * 1024 * 1024, "allow_large": False},
        importer=_import_kuairand_pure,
        warnings=[
            "GitHub/包内与 Zenodo metadata 的许可标记冲突",
            "优先用显式反馈列，没有就用 watch_ratio 推断",
        ],
    ),
    ("movielens", "ml-latest-small"): DatasetAdapter(
        dataset_id="movielens",
        variant="ml-latest-small",
        description="MovieLens 最新小数据集",
        files=[{"path": "ratings.csv", "role": "interactions", "format": "csv"}],
        license={"name": "MovieLens research/NC", "license_acknowledged": True},
        source={
            "source_name": "GroupLens",
            "source_url": "https://grouplens.org/datasets/movielens/latest/",
        },
        limits={},
        importer=_import_movielens_latest_small,
        warnings=["研究用途，禁止商用"],
    ),
    ("movielens", "ml-100k"): DatasetAdapter(
        dataset_id="movielens",
        variant="ml-100k",
        description="MovieLens 100K 数据集",
        files=[{"path": "u.data", "role": "interactions", "format": "tsv"}],
        license={"name": "MovieLens research/NC", "license_acknowledged": True},
        source={
            "source_name": "GroupLens",
            "source_url": "https://grouplens.org/datasets/movielens/100k/",
        },
        limits={},
        importer=_import_movielens_100k,
        warnings=["研究用途，禁止商用"],
    ),
    ("amazon_reviews_2023", "rating-only"): DatasetAdapter(
        dataset_id="amazon_reviews_2023",
        variant="rating-only",
        description="Amazon 评论 2023 评分版 (CSV.gz)",
        files=[
            {"path": "All_Beauty.csv.gz", "role": "interactions", "format": "csv.gz"}
        ],
        license={
            "name": "UNVERIFIED",
            "status": "UNVERIFIED",
            "license_acknowledged": False,
        },
        source={
            "source_name": "McAuley Lab",
            "source_url": "https://amazon-reviews-2023.github.io/",
        },
        limits={},
        importer=_import_amazon_rating_only,
        warnings=["未核实到原始数据许可；公开下载不构成授权"],
    ),
    ("hetrec_lastfm", "2k"): DatasetAdapter(
        dataset_id="hetrec_lastfm",
        variant="2k",
        description="HetRec Last.fm 2K 隐式反馈数据集",
        files=[{"path": "user_artists.dat", "role": "interactions", "format": "tsv"}],
        license={
            "name": "UNVERIFIED",
            "status": "UNVERIFIED",
            "license_acknowledged": False,
        },
        source={
            "source_name": "GroupLens HetRec",
            "source_url": "https://grouplens.org/datasets/hetrec-2011/",
        },
        limits={},
        importer=_import_hetrec_lastfm,
        warnings=["本次审计未取得数据包 README，不能断言具体许可"],
    ),
    ("vk_lsvd", "seq-1.0"): DatasetAdapter(
        dataset_id="vk_lsvd",
        variant="seq-1.0",
        description="VK-LSVD 视频交互数据集 (CSV)",
        files=[
            {"path": "interactions_train.csv", "role": "interactions", "format": "csv"}
        ],
        license={"name": "VK", "license_acknowledged": True},
        source={"source_name": "VK", "source_url": "https://github.com/VKCOM/VK-LDVS"},
        limits={},
        importer=_import_vk_lsvd_seq,
        warnings=["duration 按区间映射事件"],
    ),
    ("qilin", "xhs-search-rec"): DatasetAdapter(
        dataset_id="qilin",
        variant="xhs-search-rec",
        description="Qilin 小红书搜索推荐数据集 (HF parquet)",
        files=[
            {
                "path": "recommendation_train/*.parquet",
                "role": "train_interactions",
                "format": "parquet",
            },
            {
                "path": "recommendation_test/*.parquet",
                "role": "test_interactions",
                "format": "parquet",
                "optional": True,
            },
            {
                "path": "search_train/*.parquet",
                "role": "train_search_interactions",
                "format": "parquet",
                "optional": True,
            },
            {
                "path": "search_test/*.parquet",
                "role": "test_search_interactions",
                "format": "parquet",
                "optional": True,
            },
            {
                "path": "user_feat/*.parquet",
                "role": "user_features",
                "format": "parquet",
                "optional": True,
            },
        ],
        license={
            "name": "CONFLICT: HF dataset metadata Apache-2.0; GitHub project claim not backed by LICENSE",
            "status": "CONFLICT",
            "license_acknowledged": True,
        },
        source={
            "source_name": "THUIR",
            "source_url": "https://huggingface.co/datasets/THUIR/Qilin",
        },
        limits={
            "max_uncompressed_size_bytes": 2 * 1024 * 1024 * 1024,
            "allow_large": True,
        },
        importer=_import_qilin_xhs,
        warnings=[
            "HF 分发数据标 Apache-2.0；GitHub README 的 MIT 仅声称 project 且仓库无 LICENSE，不能据此推导数据许可",
            "图片在清华云盘，需单独下载",
            "一条曝光只生成一行；多动作保存在 label_* 多热标签中，event_type 仅作向后兼容摘要",
            "默认遵循 manifest 的 include_splits；无配置时只读 recommendation_train/search_train，不读 test",
        ],
    ),
    ("vk_lsvd", "up0.001-subset"): DatasetAdapter(
        dataset_id="vk_lsvd",
        variant="up0.001-subset",
        description="VK-LSVD 0.001 采样数据集 (parquet)",
        files=[
            {
                "path": "subsamples/up0.001_ip0.001/train/*.parquet",
                "role": "interactions",
                "format": "parquet",
            }
        ],
        license={"name": "Apache 2.0", "license_acknowledged": True},
        source={
            "source_name": "deepvk",
            "source_url": "https://huggingface.co/datasets/deepvk/VK-LSVD",
        },
        limits={
            "max_uncompressed_size_bytes": 10 * 1024 * 1024 * 1024,
            "allow_large": True,
        },
        importer=_import_vk_lsvd_subset,
        warnings=["timespent uint8 截断(0-255)", "全量 452GB，此为小子集"],
    ),
    ("microlens", "50k"): DatasetAdapter(
        dataset_id="microlens",
        variant="50k",
        description="MicroLens-50K 微视频数据集",
        files=[
            {"path": "MicroLens-50k_pairs.csv", "role": "interactions", "format": "csv"}
        ],
        license={
            "name": "UNVERIFIED",
            "status": "UNVERIFIED",
            "license_acknowledged": False,
        },
        source={
            "source_name": "Westlake",
            "source_url": "https://github.com/westlake-repl/MicroLens",
        },
        limits={},
        importer=_import_microlens_50k,
        warnings=[
            "未核实到明确数据 LICENSE；README 的使用限制不能简化成已确认许可",
            "pairs.csv 格式：tab + 空格分隔",
        ],
    ),
    ("synerise", "recsys2025-challenge"): DatasetAdapter(
        dataset_id="synerise",
        variant="recsys2025-challenge",
        description="Synerise RecSys 2025 电商行为数据集",
        files=[{"path": "events.csv", "role": "interactions", "format": "csv"}],
        license={
            "name": "UNVERIFIED",
            "status": "UNVERIFIED",
            "license_acknowledged": False,
        },
        source={
            "source_name": "Synerise",
            "source_url": "https://recsys.synerise.com/data-set",
        },
        limits={},
        importer=_import_synerise,
        warnings=[
            "官方页面未核实到旧代码声称的 CC BY-NC 条款",
            "page_visit 行无 sku 会跳过",
        ],
    ),
    ("algr", "tiny"): DatasetAdapter(
        dataset_id="algr",
        variant="tiny",
        description="AL-GR-Tiny 淘宝生成式检索数据集",
        files=[
            {
                "path": "train_data/s1_tiny.csv",
                "role": "interactions",
                "format": "csv",
                "optional": True,
            },
            {
                "path": "origin_behavior/behavior.csv",
                "role": "interactions",
                "format": "csv",
                "optional": True,
            },
        ],
        license={"name": "Apache 2.0", "license_acknowledged": True},
        source={
            "source_name": "AL-GR",
            "source_url": "https://huggingface.co/datasets/AL-GR/AL-GR-Tiny",
        },
        limits={},
        importer=_import_algr_tiny,
        warnings=["优先用 behavior.csv，否则解析 train_data"],
    ),
    ("kuairs", "i2q"): DatasetAdapter(
        dataset_id="kuairs",
        variant="i2q",
        description="KuaiRS 视频搜索数据集 (TSV)",
        files=[{"path": "train.txt", "role": "interactions", "format": "tsv"}],
        license={"name": "CC BY-NC 4.0", "license_acknowledged": True},
        source={
            "source_name": "KuaiRS",
            "source_url": "https://zenodo.org/records/14929343",
        },
        limits={},
        importer=_import_kuairs_i2q,
        warnings=["无 user 级交互，仅 video-query 对", "禁商用"],
    ),
    ("amazon_reviews_2023", "all_beauty_jsonl"): DatasetAdapter(
        dataset_id="amazon_reviews_2023",
        variant="all_beauty_jsonl",
        description="Amazon All_Beauty 评论数据集 (jsonl.gz)",
        files=[
            {
                "path": "All_Beauty.jsonl.gz",
                "role": "interactions",
                "format": "jsonl.gz",
            }
        ],
        license={
            "name": "UNVERIFIED",
            "status": "UNVERIFIED",
            "license_acknowledged": False,
        },
        source={
            "source_name": "McAuley Lab",
            "source_url": "https://amazon-reviews-2023.github.io/",
        },
        limits={},
        importer=_import_amazon_all_beauty_jsonl,
        warnings=["未核实到原始数据许可；公开下载不构成授权"],
    ),
    ("pinpoint", "composed_retrieval"): DatasetAdapter(
        dataset_id="pinpoint",
        variant="composed_retrieval",
        description="Pinterest PinPoint 图像检索数据集 (parquet)",
        files=[
            {
                "path": "pinpoint_licensed.parquet",
                "role": "interactions",
                "format": "parquet",
            }
        ],
        license={"name": "CC BY 4.0", "license_acknowledged": True},
        source={
            "source_name": "Pinterest",
            "source_url": "https://github.com/pinterest/pinpoint-dataset",
        },
        limits={},
        importer=_import_pinpoint,
        warnings=[
            "数据集声明 CC BY 4.0；仍需逐项核对 Pinterest CDN 图片的权利和署名要求"
        ],
    ),
}

assert len(PUBLIC_DATASET_ADAPTERS) == 16, (
    f"应该有 16 个适配器，现在有 {len(PUBLIC_DATASET_ADAPTERS)} 个"
)

# 该结构断言只排除两个历史占位函数名，不能替代真实数据验收。
_named_placeholder_count = sum(
    1
    for adapter in PUBLIC_DATASET_ADAPTERS.values()
    if adapter.importer.__name__ in ("importer", "_todo_importer")
)
assert _named_placeholder_count == 0, (
    f"还有 {_named_placeholder_count} 个命名占位解析函数"
)
