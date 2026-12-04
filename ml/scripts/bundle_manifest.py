"""模型 bundle 清单的生成与校验（纯函数，无第三方依赖）。

为什么需要这一层：serving 启动时已经校验 schema/维度/输出顺序，能挡住「明显错」的
模型，但回答不了「这个 bundle 是不是训练产出的那一份」——模型文件被替换、截断，或者
目录里多放了一个旧 schema，都能通过现有校验。清单把模型文件、特征契约、数据指纹与
版本写进一份可复现 JSON，并给出 `bundle_sha256`；serving 启动时重算，不一致就
fail-closed。

清单刻意不含时间戳与随机量：同一 bundle 重复生成必须逐字节一致，否则每次发布的指纹
都不同，无法与训练 run / MLflow 对账。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

# 清单文件名；serving 在 bundle 目录里按这个名字查找。
BUNDLE_MANIFEST_FILE = "bundle_manifest.json"

# 清单结构版本：字段语义变化必须递增，避免新旧清单被混读。
BUNDLE_SCHEMA_VERSION = "bundle-manifest-v1"

# 任何可加载 bundle 都必须带的两个契约文件（serving 也依赖它们）。
REQUIRED_BUNDLE_FILES = ("feature_schema.json", "artifact_metadata.json")


def sha256_file(path: Path | str) -> str:
    """计算文件内容的 SHA-256（分块读取，避免大模型一次性进内存）。"""
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_json_object(path: Path | str) -> dict[str, Any]:
    """读取 JSON 文件并断言顶层是 object；缺失或格式错误一律抛 ValueError。"""
    file = Path(path)
    if not file.exists():
        raise ValueError(f"缺少文件: {file}")
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"{file.name} 不是合法 JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{file.name} 顶层必须是 JSON object")
    return data


def read_contract(bundle: Path | str) -> dict[str, Any]:
    """从 bundle 的 schema/metadata 里读出并交叉校验特征契约。

    这里只做「两份文件互相一致 + 维度自洽」的最小校验；serving 仍会按自己的契约
    常量再校验一次。重复校验是刻意的：清单不能成为绕过 serving 门禁的旁路。

    Returns:
        ``{feature_dim, feature_contract_version, feature_names_sha256}``。

    Raises:
        ValueError: 文件缺失、维度非法、名称顺序不一致或契约版本冲突。
    """
    directory = Path(bundle)
    schema = load_json_object(directory / "feature_schema.json")
    metadata = load_json_object(directory / "artifact_metadata.json")

    dim = int(schema.get("feature_dim", -1))
    names = schema.get("feature_names")
    if dim <= 0:
        raise ValueError("feature_schema.feature_dim 必须是正整数")
    if not isinstance(names, list) or len(names) != dim:
        raise ValueError("feature_schema.feature_names 数量与 feature_dim 不一致")
    if metadata.get("feature_names") != names:
        raise ValueError("artifact_metadata 与 feature_schema 的特征名称/顺序不一致")
    metadata_dim = (metadata.get("stats") or {}).get("num_features")
    if metadata_dim is not None and int(metadata_dim) != dim:
        raise ValueError("artifact_metadata 与 feature_schema 的特征维度不一致")

    schema_contract = schema.get("feature_contract_version")
    metadata_contract = metadata.get("feature_contract_version")
    # 契约版本允许只写在一边：粗排 xgb 制品历史上只写 schema，精排两边都写。
    # 只有「两边都写了且不一致」才是真冲突——那种情况说明文件来自不同次训练。
    if (
        schema_contract is not None
        and metadata_contract is not None
        and schema_contract != metadata_contract
    ):
        raise ValueError("feature_schema 与 artifact_metadata 的契约版本不一致")
    contract_version = schema_contract if schema_contract is not None else metadata_contract

    canonical_names = json.dumps(names, ensure_ascii=False, separators=(",", ":"))
    return {
        "feature_dim": dim,
        "feature_contract_version": contract_version,
        "feature_names_sha256": hashlib.sha256(
            canonical_names.encode("utf-8")
        ).hexdigest(),
    }


def collect_files(
    bundle: Path | str, exclude: Iterable[str] = ()
) -> list[dict[str, Any]]:
    """按路径字典序收集 bundle 内所有文件的大小与哈希。

    排除清单自身，避免「生成清单 → 哈希变化 → 再生成」的自引用循环。
    """
    directory = Path(bundle)
    if not directory.is_dir():
        raise ValueError(f"bundle 目录不存在: {directory}")
    ignored = {BUNDLE_MANIFEST_FILE, *exclude}
    files = sorted(
        (path for path in directory.iterdir() if path.is_file()),
        key=lambda path: path.name,
    )
    entries = [
        {
            "path": path.name,
            "bytes": path.stat().st_size,
            "sha256": sha256_file(path),
        }
        for path in files
        if path.name not in ignored
    ]
    if not entries:
        raise ValueError(f"bundle 目录为空: {directory}")
    return entries


def bundle_digest(
    model: Mapping[str, Any],
    contract: Mapping[str, Any],
    files: Sequence[Mapping[str, Any]],
    data: Mapping[str, Any] | None,
) -> str:
    """对清单的可变部分做规范化 JSON 哈希，得到 bundle 指纹。

    字段顺序由 `sort_keys` 固定，分隔符压缩成最短形式，保证跨机器、跨语言可复现。
    """
    canonical = json.dumps(
        {
            "schema": BUNDLE_SCHEMA_VERSION,
            "model": model,
            "contract": contract,
            "files": files,
            "data": data,
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_manifest(
    bundle: Path | str,
    *,
    model_name: str | None = None,
    model_version: str | None = None,
    data_manifest: Path | str | None = None,
) -> dict[str, Any]:
    """为一个已训练好的 bundle 生成清单。

    Args:
        bundle: 模型子目录（含模型文件、feature_schema.json、artifact_metadata.json）。
        model_name: 覆盖 metadata 里的模型名；默认取 `artifact_metadata.model_name`。
        model_version: 覆盖版本；默认取 `artifact_metadata.version`。
        data_manifest: 可选的数据清单文件（如 `fixture_manifest.json`），
            只记录其文件名与 sha256，不解析内容。

    Returns:
        可直接序列化为 `bundle_manifest.json` 的 dict。
    """
    directory = Path(bundle)
    metadata = load_json_object(directory / "artifact_metadata.json")
    contract = read_contract(directory)
    model = {
        "name": str(model_name or metadata.get("model_name") or directory.name),
        "version": str(model_version or metadata.get("version") or "unknown"),
    }
    data: dict[str, Any] | None = None
    if data_manifest is not None:
        manifest_path = Path(data_manifest)
        data = {
            "source": manifest_path.name,
            "sha256": sha256_file(manifest_path),
        }
    files = collect_files(directory)
    missing = [name for name in REQUIRED_BUNDLE_FILES if name not in {f["path"] for f in files}]
    if missing:
        raise ValueError("bundle 缺少必需文件: " + ", ".join(missing))
    return {
        "schema": BUNDLE_SCHEMA_VERSION,
        "model": model,
        "contract": contract,
        "files": files,
        "data": data,
        "bundle_sha256": bundle_digest(model, contract, files, data),
    }


def write_manifest(manifest: Mapping[str, Any], path: Path | str) -> str:
    """按固定键序写出清单（LF 换行）并返回文件指纹。

    使用显式 newline="\\n"：Windows 上默认文本模式会把 \\n 翻译成 \\r\\n，
    这会让同一清单在不同平台的 sha256 不同。
    """
    target = Path(path)
    text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    with target.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def verify_manifest(
    bundle: Path | str,
    manifest: Mapping[str, Any] | None = None,
    *,
    expected_dim: int | None = None,
    expected_contract: str | None = None,
    require_model_file: str | None = None,
) -> dict[str, Any]:
    """重算并校验 bundle 清单，任一处不一致都抛 ValueError。

    校验项：
    1. 清单结构版本；
    2. 文件集合完全一致（缺失与多余都算失败——多余的旧文件可能就是被替换的模型）；
    3. 每个文件的大小与 sha256；
    4. `bundle_sha256` 未被改写；
    5. 可选的契约维度/版本与调用方期望一致。

    Returns:
        校验通过的清单本身（调用方可取 `model`/`contract`/`bundle_sha256`）。
    """
    directory = Path(bundle)
    raw: Mapping[str, Any]
    if manifest is None:
        raw = load_json_object(directory / BUNDLE_MANIFEST_FILE)
    else:
        raw = manifest
    if raw.get("schema") != BUNDLE_SCHEMA_VERSION:
        raise ValueError(
            f"不支持的 bundle 清单版本: {raw.get('schema')!r}（期望 {BUNDLE_SCHEMA_VERSION}）"
        )

    contract = raw.get("contract") or {}
    if expected_dim is not None and int(contract.get("feature_dim", -1)) != int(expected_dim):
        raise ValueError(
            f"bundle 契约维度 {contract.get('feature_dim')} != 期望 {expected_dim}"
        )
    if (
        expected_contract is not None
        and contract.get("feature_contract_version") != expected_contract
    ):
        raise ValueError(
            f"bundle 契约版本 {contract.get('feature_contract_version')!r} != 期望 {expected_contract!r}"
        )

    files = raw.get("files")
    if not isinstance(files, list) or not files:
        raise ValueError("bundle 清单缺少 files")
    listed: dict[str, Mapping[str, Any]] = {}
    for entry in files:
        if not isinstance(entry, Mapping) or not isinstance(entry.get("path"), str):
            raise ValueError("bundle 清单的 files 条目格式非法")
        listed[entry["path"]] = entry
    if len(listed) != len(files):
        raise ValueError("bundle 清单存在重复文件条目")

    if require_model_file is not None and require_model_file not in listed:
        raise ValueError(f"bundle 清单未包含模型文件 {require_model_file}")

    actual = {
        path.name
        for path in directory.iterdir()
        if path.is_file() and path.name != BUNDLE_MANIFEST_FILE
    }
    missing = sorted(set(listed) - actual)
    extra = sorted(actual - set(listed))
    if missing or extra:
        raise ValueError(
            f"bundle 文件集合与清单不一致: 缺失={missing or '无'} 多余={extra or '无'}"
        )

    for name, entry in listed.items():
        path = directory / name
        if path.stat().st_size != int(entry.get("bytes", -1)):
            raise ValueError(f"{name} 大小与清单不一致")
        if sha256_file(path) != entry.get("sha256"):
            raise ValueError(f"{name} 哈希与清单不一致（文件被修改或替换）")

    digest = bundle_digest(
        raw.get("model") or {},
        contract,
        files,
        raw.get("data"),
    )
    if digest != raw.get("bundle_sha256"):
        raise ValueError("bundle_sha256 与内容不一致（清单被改写）")
    return dict(raw)
