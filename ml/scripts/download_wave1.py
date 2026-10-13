#!/usr/bin/env python3
"""旧版 Wave 1 下载器，目标目录默认为仓库根 ``datasets/``。

每个子进程最多运行 600 秒，失败会记录后继续其他任务；需要可覆盖目标目录或显式选择
wave 时应使用 ``download_datasets.py``。下载成功只代表命令退出为零，不代表数据完整或已获许可。
"""

import os
import subprocess
from pathlib import Path

ROOT = Path(
    os.getenv("DATASETS_DIR", str(Path(__file__).resolve().parents[2] / "datasets"))
)
ROOT.mkdir(parents=True, exist_ok=True)
os.environ["HF_HOME"] = str(ROOT / "_hf_cache")
os.environ["HF_HUB_CACHE"] = str(ROOT / "_hf_cache" / "hub")
os.environ["HF_DATASETS_CACHE"] = str(ROOT / "_hf_cache" / "datasets")


def run(cmd: list[str], cwd: str | Path | None = None) -> bool:
    """执行外部下载命令并保留其返回码，供 wave1 编排脚本复用。

    Args:
        cmd: 命令及参数列表（不经 shell 解析）。
        cwd: 子进程工作目录；None 继承当前进程。

    Returns:
        bool: 退出码为 0 返回 True，否则 False；不抛出子进程异常。

    Note:
        副作用：执行外部命令（网络下载/写盘由被调用命令决定），
        stdout/stderr 直接透传到当前终端。
    """
    print(f"\n>>> {' '.join(cmd)}")
    try:
        result = subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True, timeout=600
        )
        if result.returncode == 0:
            print("✅ OK")
            return True
        else:
            print(f"❌ FAILED: {result.stderr[:300]}")
            return False
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        print(f"❌ ERROR: {e}")
        return False


KUAIREC_ZIP = ROOT / "kuairec" / "raw" / "KuaiRec.zip"
INSTAGRAM_RAW = ROOT / "instagram_2026" / "raw"
INSTAGRAM_USERS = INSTAGRAM_RAW / "users.json"
MOVIELENS_RAW = ROOT / "movielens_small" / "raw"
MOVIELENS_ZIP = MOVIELENS_RAW / "ml-latest-small.zip"

datasets = [
    (
        "KuaiRec small_matrix",
        [
            "powershell",
            "-Command",
            f"Invoke-WebRequest -Uri 'https://zenodo.org/records/18164998/files/KuaiRec.zip?download=1' -OutFile '{KUAIREC_ZIP}'",
        ],
    ),
    (
        "AL-GR-Tiny",
        [
            "huggingface-cli",
            "download",
            "--repo-type",
            "dataset",
            "AL-GR/AL-GR-Tiny",
            "--local-dir",
            str(ROOT / "algr_tiny" / "raw"),
        ],
    ),
    (
        "PinPoint",
        [
            "git",
            "clone",
            "--depth",
            "1",
            "https://github.com/pinterest/pinpoint-dataset.git",
            str(ROOT / "pinpoint" / "raw"),
        ],
    ),
    (
        "Instagram User Dataset 2026",
        [
            "powershell",
            "-Command",
            f"New-Item -ItemType Directory -Force '{INSTAGRAM_RAW}' | Out-Null; "
            f"Invoke-WebRequest -Uri 'https://zenodo.org/records/20624745/files/users.json?download=1' -OutFile '{INSTAGRAM_USERS}'",
        ],
    ),
    (
        "MovieLens ml-latest-small",
        [
            "powershell",
            "-Command",
            f"New-Item -ItemType Directory -Force '{MOVIELENS_RAW}' | Out-Null; "
            f"Invoke-WebRequest -Uri 'https://files.grouplens.org/datasets/movielens/ml-latest-small.zip' -OutFile '{MOVIELENS_ZIP}'",
        ],
    ),
    (
        "Qilin小红书",
        [
            "huggingface-cli",
            "download",
            "--repo-type",
            "dataset",
            "THUIR/Qilin",
            "--local-dir",
            str(ROOT / "qilin" / "raw"),
        ],
    ),
]

if __name__ == "__main__":
    print("=" * 60)
    print(f"开始下载Wave1轻量数据集到 {ROOT}")
    print("=" * 60)
    results = []
    for name, cmd in datasets:
        print(f"\n📥 下载: {name}")
        target_dir = ROOT / name.lower().replace(" ", "_") / "raw"
        if "git" == cmd[0]:
            target_dir = Path(cmd[-1])
        elif "Invoke-WebRequest" in " ".join(cmd):
            for i, part in enumerate(cmd):
                if part == "-OutFile" and i + 1 < len(cmd):
                    target_dir = Path(cmd[i + 1].strip("'")).parent
                    break
        target_dir.mkdir(parents=True, exist_ok=True)
        ok = run(cmd)
        results.append((name, ok, target_dir))

    print("\n" + "=" * 60)
    print("下载结果汇总：")
    manifest = [
        "# 下载清单 - Wave1轻量数据集\n生成时间: 2026-07-14\n\n| 数据集 | 状态 | 路径 |\n|--------|------|------|"
    ]
    for name, ok, path in results:
        status = "✅ 下载命令成功（未验指纹）" if ok else "❌ 跳过/失败"
        manifest.append(f"| {name} | {status} | `{path}` |")
        print(f"{status}: {name} -> {path}")

    # 写manifest
    (ROOT / "DOWNLOAD_MANIFEST.md").write_text("\n".join(manifest), encoding="utf-8")
    print(f"\n📝 清单写入: {ROOT / 'DOWNLOAD_MANIFEST.md'}")
    failed_count = sum(1 for _, ok, _ in results if not ok)
    if failed_count:
        print(f"❌ Wave1 有 {failed_count} 个下载命令失败")
        raise SystemExit(1)
    print("所有下载命令均返回成功；使用前仍须核对许可、文件大小和 SHA-256。")
