"""锁定/校验模型 bundle：生成 `bundle_manifest.json` 或按清单验证。

用法::

    # 训练产物落盘后锁定
    python ml/scripts/lock_bundle.py \\
        --bundle .ci/models/dcnv2 --model-file dcnv2_model.onnx \\
        --data-manifest .ci/fixture/fixture_manifest.json

    # 发布前/服务启动前校验
    python ml/scripts/lock_bundle.py \\
        --bundle .ci/models/dcnv2 --verify \\
        --expected-contract fine-v2 --expected-dim 500

退出码：0 成功、1 校验失败、2 参数错误。失败原因打印到 stderr，不回退到「跳过校验」。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

# 直接执行 ``python ml/scripts/lock_bundle.py`` 时把 ml 根加入导入路径，
# 与 tests/python/ml 的约定保持一致。
_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.bundle_manifest import (  # noqa: E402
    BUNDLE_MANIFEST_FILE,
    build_manifest,
    verify_manifest,
    write_manifest,
)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数；语义见 ``--help``。"""
    parser = argparse.ArgumentParser(description="生成或校验模型 bundle 清单")
    parser.add_argument("--bundle", type=Path, required=True, help="模型子目录")
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help=f"清单输出路径，默认 <bundle>/{BUNDLE_MANIFEST_FILE}",
    )
    parser.add_argument("--model-name", default=None, help="覆盖模型名")
    parser.add_argument("--model-version", default=None, help="覆盖模型版本")
    parser.add_argument(
        "--data-manifest",
        type=Path,
        default=None,
        help="可选的数据清单文件，记录其 sha256 作为数据指纹",
    )
    parser.add_argument("--verify", action="store_true", help="按已有清单校验")
    parser.add_argument("--expected-dim", type=int, default=None, help="期望特征维度")
    parser.add_argument("--expected-contract", default=None, help="期望特征契约版本")
    parser.add_argument(
        "--model-file", default=None, help="期望出现在清单里的模型文件名"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：生成或校验清单，打印一行可归档的摘要 JSON。"""
    args = parse_args(argv)
    if args.verify:
        try:
            manifest = verify_manifest(
                args.bundle,
                expected_dim=args.expected_dim,
                expected_contract=args.expected_contract,
                require_model_file=args.model_file,
            )
        except (ValueError, OSError) as exc:
            print(f"bundle 校验失败: {exc}", file=sys.stderr)
            return 1
        print(
            "bundle 校验通过: "
            + json.dumps(
                {
                    "bundle": str(args.bundle),
                    "bundle_sha256": manifest.get("bundle_sha256"),
                    "model": manifest.get("model"),
                    "contract": manifest.get("contract"),
                    "files": len(manifest.get("files") or []),
                },
                ensure_ascii=False,
            )
        )
        return 0

    try:
        manifest = build_manifest(
            args.bundle,
            model_name=args.model_name,
            model_version=args.model_version,
            data_manifest=args.data_manifest,
        )
    except (ValueError, OSError) as exc:
        print(f"bundle 锁定失败: {exc}", file=sys.stderr)
        return 1

    out = args.out or (args.bundle / BUNDLE_MANIFEST_FILE)
    try:
        manifest_sha = write_manifest(manifest, out)
    except OSError as exc:
        print(f"清单写入失败: {exc}", file=sys.stderr)
        return 1
    print(
        "bundle 已锁定: "
        + json.dumps(
            {
                "bundle": str(args.bundle),
                "manifest": str(out),
                "manifest_sha256": manifest_sha,
                "bundle_sha256": manifest["bundle_sha256"],
                "model": manifest["model"],
                "contract": manifest["contract"],
                "files": len(manifest["files"]),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
