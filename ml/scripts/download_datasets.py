#!/usr/bin/env python3
"""download_datasets — 公开数据集下载助手

按 wave 调用已登记的数据源下载命令。目标根目录和 Hugging Face 缓存默认位于仓库根
``datasets/``，可由 ``DATASETS_DIR`` 覆盖。某个任务失败不会中止同一 wave 的后续
任务，但进程最终会返回非零退出码。下载成功只表示传输命令退出为零，不表示文件
完整、适配器可用或许可已获确认；使用前仍须核对来源条款、文件指纹和 manifest。

每个任务独立执行并记录返回码，失败任务不会阻断同一 wave 的其余任务，最终以聚合退出码
通知 CI。目标目录和 HF 缓存可通过环境变量隔离；重复运行复用已存在下载，不自动删除用户文件。

怎么用：
python scripts/download_datasets.py --wave 1  # 下第一批轻量数据集
python scripts/download_datasets.py --all     # 运行全部已登记下载任务
python scripts/download_datasets.py --list    # 查看已登记任务
"""

import argparse
import os
import subprocess
import sys
import zipfile
from pathlib import Path

# DATASETS_DIR 同时控制下载目标和本地 Hugging Face 缓存根目录；这样验收环境可以把
# 大文件放到独立磁盘，而不会改写用户默认目录。未设置时回退到仓库根下的 datasets/。
ROOT = Path(
    os.getenv("DATASETS_DIR", str(Path(__file__).resolve().parents[2] / "datasets"))
)


def _ensure_env():
    """创建目标根目录，并在调用方未设置时建立隔离的 ``HF_HOME`` 缓存目录。"""
    os.environ.setdefault("HF_HOME", str(ROOT / "_hf_cache"))
    os.makedirs(ROOT, exist_ok=True)


def _run(cmd: list[str], cwd: Path | None = None) -> int:
    """执行一个下载命令，最多打印 500 个 stderr 字符并返回原始退出码。

    单任务失败不会在此处抛出或终止 wave；上层汇总所有返回码后再决定进程退出状态。
    """
    print(f"  $ {' '.join(cmd)}")
    # 下载命令可能长时间无输出（大文件/慢网），设置 10 分钟上限避免 CI 挂死。
    result = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=600)
    if result.returncode != 0:
        print(f"  错误: {result.stderr[:500]}")
    return result.returncode


def _extract(archive: Path, dest: Path) -> int:
    """按归档类型解压：.zip 用 Python zipfile，.tar.gz/.tgz/.tar 用 tar。

    GNU tar 无法解压 zip（Linux CI 上 ``tar -xzf x.zip`` 直接失败），因此 zip 必须走
    zipfile；返回 0 表示成功，异常或子进程失败返回 1。
    """
    name = archive.name.lower()
    if name.endswith(".zip"):
        try:
            with zipfile.ZipFile(archive) as zf:
                zf.extractall(dest)
            return 0
        except (zipfile.BadZipFile, OSError) as e:
            print(f"  错误: 解压 {archive.name} 失败: {e}")
            return 1
    return _run(["tar", "-xzf", str(archive), "-C", str(dest)])


def download_qilin():
    """Wave1: 下载 HF 上的 THUIR/Qilin 分发文件；图片资源不在此命令内。"""
    print("[Wave 1] Qilin HF parquet（不含另行分发的图片资源）")
    dest = ROOT / "Qilin" / "raw"
    return _run(
        [
            sys.executable,
            "-m",
            "huggingface_hub.commands.huggingface_cli",
            "download",
            "--repo-type",
            "dataset",
            "THUIR/Qilin",
            "--local-dir",
            str(dest),
        ]
    )


def download_kuairs():
    """Wave1: 下载KuaiRS快手I2Q数据集，388MB"""
    print("[Wave 1] KuaiRS 快手搜素数据集，388MB")
    dest = ROOT / "kuairs" / "raw"
    dest.mkdir(parents=True, exist_ok=True)
    url = "https://zenodo.org/record/14929343/files/KuaiRS.tar.gz"
    rc = _run(["curl", "--fail", "-L", "-o", str(dest / "KuaiRS.tar.gz"), url])
    if rc == 0:
        rc = _run(["tar", "-xzf", str(dest / "KuaiRS.tar.gz"), "-C", str(dest)])
    return rc


def download_kuairec():
    """Wave1: 下载KuaiRec 2.0（Zenodo官方归档，~437MB zip）
    解压后 data/big_matrix.csv 供 import_kuairec.py 消费。
    注意：原 kuairec.com/csv_files/ 直链未实测稳定性，改用 Zenodo records/18164998。
    """
    print("[Wave 1] KuaiRec 快手稠密交互数据集，~437MB（Zenodo zip）")
    dest = ROOT / "kuairec"
    dest.mkdir(parents=True, exist_ok=True)
    raw = dest / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    zip_path = dest / "KuaiRec.zip"
    url = "https://zenodo.org/records/18164998/files/KuaiRec.zip"
    rc = _run(["curl", "--fail", "-L", "-o", str(zip_path), url])
    if rc == 0:
        # 解压到 raw/，Zenodo 包内含 data/big_matrix.csv 等；zip 必须用 zipfile 解压。
        rc = _extract(zip_path, raw)
    return rc


def download_kuaisar():
    """Wave1: 下载KuaiSAR（Zenodo官方归档，small版~488MB zip）
    解压后供 import_kuaisar.py 消费。
    注意：原 kuairec.com/csv_files/KuaiSAR_data.csv 直链未实测稳定性，改用 Zenodo record/8181109（单数）。
    """
    print("[Wave 1] KuaiSAR 快手搜索推荐时序数据集，~488MB（Zenodo zip）")
    dest = ROOT / "kuaisar"
    dest.mkdir(parents=True, exist_ok=True)
    raw = dest / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    zip_path = dest / "KuaiSAR.zip"
    url = "https://zenodo.org/record/8181109/files/KuaiSAR.zip"
    rc = _run(["curl", "--fail", "-L", "-o", str(zip_path), url])
    if rc == 0:
        rc = _extract(zip_path, raw)
    return rc


def download_amazon_all_beauty():
    """Wave1: 下载Amazon All_Beauty评论，~150MB"""
    print("[Wave 1] Amazon All_Beauty评论，~150MB")
    dest = ROOT / "amazon2023" / "raw"
    dest.mkdir(parents=True, exist_ok=True)
    url = "https://mcauleylab.ucsd.edu/public_datasets/data/amazon_2023/raw/review_categories/All_Beauty.jsonl.gz"
    return _run(["curl", "--fail", "-L", "-o", str(dest / "All_Beauty.jsonl.gz"), url])


def download_vk_lsvd_subset():
    """Wave2: 下载VK-LSVD 0.001采样子集，~5GB"""
    print("[Wave 2] VK-LSVD 0.001子采样parquet，~5GB")
    dest = ROOT / "vk_lsvd" / "raw"
    script = f"""
from huggingface_hub import hf_hub_download
root = r'{dest}'
subsample = 'up0.001_ip0.001'
files = (
    [f'subsamples/{{subsample}}/train/week_{{i:02}}.parquet' for i in range(25)]
    + [f'subsamples/{{subsample}}/validation/week_25.parquet']
    + ['metadata/users_metadata.parquet', 'metadata/items_metadata.parquet', 'metadata/item_embeddings.npz']
)
failures = []
for f in files:
    print(f'下载 {{f}}...')
    # 下载异常类型庞杂（断网/认证/文件缺失/仓库下线），有意宽收窄：聚合到 failures
    # 逐个报告并继续下载其余文件，最后统一以退出码 1 失败。
    try:
        hf_hub_download(repo_id='deepvk/VK-LSVD', repo_type='dataset', filename=f, local_dir=root)
    except Exception as e:
        failures.append((f, str(e)))
        print(f'下载{{f}}失败: {{e}}')
if failures:
    print(f'有 {{len(failures)}} 个文件下载失败')
    raise SystemExit(1)
print('全部登记文件下载完成')
"""
    return _run([sys.executable, "-c", script])


def download_synerise():
    """Wave2: 下载Synerise RecSys2025数据集，1.3GB"""
    print("[Wave 2] Synerise RecSys2025电商数据集，1.3GB")
    dest = ROOT / "synerise" / "raw"
    dest.mkdir(parents=True, exist_ok=True)
    url = "https://data.recsys.synerise.com/dataset/challenge_dataset.tar.gz"
    rc = _run(
        ["curl", "--fail", "-L", "-o", str(dest / "challenge_dataset.tar.gz"), url]
    )
    if rc == 0:
        rc = _run(
            ["tar", "-xzf", str(dest / "challenge_dataset.tar.gz"), "-C", str(dest)]
        )
    return rc


def download_pinpoint():
    """Wave2: git clone Pinterest PinPoint数据集，~50MB"""
    print("[Wave 2] Pinterest PinPoint图像检索数据集，~50MB")
    dest = ROOT / "pinpoint" / "raw"
    return _run(
        ["git", "clone", "https://github.com/pinterest/pinpoint-dataset.git", str(dest)]
    )


def download_microlens_50k():
    """Wave3: 下载MicroLens-50K，~200MB"""
    print("[Wave 3] MicroLens-50K微视频数据集，~200MB")
    dest = ROOT / "microlens50k" / "raw"
    dest.mkdir(parents=True, exist_ok=True)
    base = "https://recsys.westlake.edu.cn/MicroLens-50k-Dataset"
    files = [
        ("MicroLens-50k_pairs.csv", f"{base}/MicroLens-50k_pairs.csv"),
        ("MicroLens-50k_titles.csv", f"{base}/MicroLens-50k_titles.csv"),
        (
            "MicroLens-50k_likes_and_views.txt",
            f"{base}/MicroLens-50k_likes_and_views.txt",
        ),
    ]
    rc = 0
    for name, url in files:
        # 站点对无 UA 的 curl 请求可能返回 403；带浏览器 UA 规避静态文件网关拦截。
        rc |= _run(
            [
                "curl",
                "--fail",
                "-L",
                "-A",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
                "-o",
                str(dest / name),
                url,
            ]
        )
    return rc


def download_algr_tiny():
    """Wave3: 下载AL-GR-Tiny，~100MB"""
    print("[Wave 3] AL-GR-Tiny淘宝生成式检索数据集，~100MB")
    dest = ROOT / "algr_tiny" / "raw"
    return _run(
        [
            sys.executable,
            "-m",
            "huggingface_hub.commands.huggingface_cli",
            "download",
            "--repo-type",
            "dataset",
            "AL-GR/AL-GR-Tiny",
            "--include",
            "train_data/s1_tiny.csv",
            "--local-dir",
            str(dest),
        ]
    )


def download_kuairand():
    """Wave1: 下载KuaiRand-Pure（Zenodo官方归档，~194MB tar.gz）
    解压后 data/log_*.csv 供 import_kuairand.py 与 ml adapter kuairand/pure-1.0 消费。
    GitHub 包内条款与 Zenodo metadata 的许可标记存在冲突，下载不代表完成许可审查。
    """
    print("[Wave 1] KuaiRand-Pure 快手无偏推荐数据集，~194MB（Zenodo tar.gz）")
    dest = ROOT / "kuairand"
    dest.mkdir(parents=True, exist_ok=True)
    raw = dest / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    tgz_path = dest / "KuaiRand-Pure.tar.gz"
    url = "https://zenodo.org/records/10439422/files/KuaiRand-Pure.tar.gz"
    rc = _run(["curl", "--fail", "-L", "-o", str(tgz_path), url])
    if rc == 0:
        rc = _run(["tar", "-xzf", str(tgz_path), "-C", str(raw)])
    return rc


def download_kuairand_captions():
    """Wave1: 下载KuaiRand语义补充包（Zenodo独立record 18159199）
    含 video_captions.csv + video_categories.csv，给 KuaiRand 补 caption/tag/category。
    实际归档约 6.9GB（远超早期注释的 4MB），下载前确认磁盘空间。
    """
    print("[Wave 1] KuaiRand captions/categories 补充包，~6.9GB（Zenodo）")
    dest = ROOT / "kuairand" / "raw"
    dest.mkdir(parents=True, exist_ok=True)
    base = "https://zenodo.org/records/18159199/files"
    rc = 0
    rc |= _run(
        [
            "curl",
            "--fail",
            "-L",
            "-o",
            str(dest / "kuairand_video_captions.csv"),
            f"{base}/kuairand_video_captions.csv",
        ]
    )
    rc |= _run(
        [
            "curl",
            "--fail",
            "-L",
            "-o",
            str(dest / "kuairand_video_categories.csv"),
            f"{base}/kuairand_video_categories.csv",
        ]
    )
    return rc


# wave和下载函数的映射
WAVE_MAP = {
    1: [
        download_qilin,
        download_kuairs,
        download_kuairec,
        download_kuaisar,
        download_kuairand,
        download_kuairand_captions,
        download_amazon_all_beauty,
    ],
    2: [download_vk_lsvd_subset, download_synerise, download_pinpoint],
    3: [download_microlens_50k, download_algr_tiny],
}


def main(argv: list[str] | None = None) -> int:
    """运行所选下载任务，并用退出码汇总所有任务状态。"""
    parser = argparse.ArgumentParser(description="下载公开推荐数据集")
    parser.add_argument(
        "--wave", type=int, choices=[1, 2, 3], help="下载第几批，1=轻量，2=中等，3=可选"
    )
    parser.add_argument("--all", action="store_true", help="下载所有批次")
    parser.add_argument("--list", action="store_true", help="列出可下载的数据集")
    args = parser.parse_args(argv)

    _ensure_env()

    if args.list:
        for wave, downloads in WAVE_MAP.items():
            print(f"Wave {wave}:")
            for fn in downloads:
                print(f"  - {fn.__name__}: {fn.__doc__.strip().splitlines()[0]}")
        return 0

    if args.all:
        waves = [1, 2, 3]
    elif args.wave:
        waves = [args.wave]
    else:
        parser.print_help()
        return 0

    failed: list[str] = []
    for wave in waves:
        print(f"\n=== 正在下载 Wave {wave} ===")
        for fn in WAVE_MAP[wave]:
            try:
                return_code = fn()
                if return_code != 0:
                    failed.append(fn.__name__)
                    print(f"  下载任务失败 {fn.__name__}: exit code {return_code}")
            except Exception as e:
                failed.append(fn.__name__)
                print(f"  下载失败 {fn.__name__}: {e}")
    if failed:
        print(f"\n下载任务未全部完成，失败 {len(failed)} 个: {', '.join(failed)}")
        return 1
    print("\n所有已选择的下载命令均返回成功；仍需执行文件指纹和适配器验收。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
