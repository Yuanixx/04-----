"""已登记后端导入任务的分阶段编排器。

它不代表仓库中所有数据源均已覆盖。Qilin 旧版扁平骨架不支持官方嵌套 parquet，
KuaiSAR 后端原型期望的 rec_inter/src_inter 也不同于 ML adapter 的官方文件契约；
二者都不进入默认 phase，应先规范化并建立单独的数据库导入契约。同样地，
KuaiRec/KuaiRand/VK-LSVD/MicroLens 导入器尚未通过验收，也不进入默认 phase。
默认 phase 只登记已验收的 Tenrec、Amazon Reviews（默认 All_Beauty 类目）和
TikTok-MMSSL 导入器，以及 Embedding/ES 重建和验证脚本。脚本从 ``backend/scripts``
运行，输入阶段名/CLI 标志，输出子进程日志和 0/1；真实执行继承各脚本的存储副作用
且不是事务，失败不回滚已完成阶段。dry-run 不启动子进程。
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).parent

PHASE_SCRIPTS = {
    "1_smoke": [
        ("Tenrec 冒烟", "import_tenrec.py", []),
    ],
    "2_dev": [
        ("Amazon Reviews", "import_amazon_reviews.py", []),
        ("TikTok-MMSSL", "import_tiktok_mmssl.py", []),
        ("Embedding构建", "build_embeddings.py", []),
        ("ES索引重建", "reindex_es.py", ["--recreate"]),
    ],
    "3_scale": [
        ("Tenrec 全量", "import_tenrec.py", []),
    ],
    "verify": [
        ("数据健康检查", "verify_data_health.py", []),
        ("导入验证", "verify_import.py", []),
    ],
}


def run_phase(phase: str, dry_run: bool = False) -> int:
    """顺序执行一个登记阶段并返回 0（全成功）或 1（未知/任一失败）。

    ``phase`` 必须已登记，``dry_run`` 时仅打印命令。子进程以脚本目录为 cwd；启动
    异常传播，非零退出被汇总。冒烟失败立即停止，其他阶段继续；无清理或回滚。
    """
    scripts = PHASE_SCRIPTS.get(phase, [])
    if not scripts:
        print(f"未知Phase: {phase}，可选: {list(PHASE_SCRIPTS.keys())}")
        return 1

    print(f"\n{'=' * 60}")
    print(f"执行Phase: {phase} ({len(scripts)} 个脚本)")
    print(f"{'=' * 60}")

    all_ok = True
    for name, script, args in scripts:
        script_path = SCRIPT_DIR / script
        cmd = [sys.executable, str(script_path)] + args
        print(f"\n--- [{name}] ---")
        print(f"  命令: {' '.join(cmd)}")
        if dry_run:
            print("  (dry-run, 跳过执行)")
            continue
        proc = subprocess.run(cmd, cwd=str(SCRIPT_DIR))
        if proc.returncode != 0:
            print(f"  ❌ 失败 (exit code: {proc.returncode})")
            all_ok = False
            if phase == "1_smoke":
                print("  冒烟测试失败，终止后续导入。")
                return 1
        else:
            print("  ✅ 完成")

    print(f"\n{'=' * 60}")
    if dry_run:
        print(f"Phase {phase} dry-run 完成（未执行脚本）")
    else:
        print(f"Phase {phase} {'✅ 全部成功' if all_ok else '⚠️ 部分失败'}")
    print(f"{'=' * 60}")
    return 0 if all_ok else 1


def main(argv: list[str] | None = None) -> int:
    """解析阶段、全量与 dry-run 参数，执行编排并返回状态码。

    ``argv=None`` 读取真实 CLI；全量顺序固定并在各导入阶段后验证。参数错误由 argparse
    退出，实际文件/数据库/网络副作用来自 ``run_phase``，可重复性由子脚本决定。
    """
    parser = argparse.ArgumentParser(description="统一导入编排")
    parser.add_argument(
        "phase",
        nargs="?",
        default="1_smoke",
        choices=list(PHASE_SCRIPTS.keys()),
        help="执行的Phase",
    )
    parser.add_argument("--dry-run", action="store_true", help="只打印命令不执行")
    parser.add_argument("--all", action="store_true", help="按顺序执行所有Phase")
    args = parser.parse_args(argv)

    if args.all:
        all_ok = True
        for phase in ["1_smoke", "verify", "2_dev", "verify", "3_scale", "verify"]:
            code = run_phase(phase, args.dry_run)
            if code != 0:
                all_ok = False
                if phase == "1_smoke":
                    break
        return 0 if all_ok else 1
    return run_phase(args.phase, args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
