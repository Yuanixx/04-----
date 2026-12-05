"""清理本地媒体存储与数据库之间的双向孤儿：磁盘垃圾文件与失效引用。

两条不一致都会真实伤人或占资源：

- 磁盘有、库里没人引用（``orphan_files``）：上传成功但笔记未发布/被驳回删除后，
  文件会永久留在磁盘上，长期把磁盘吃满；
- 库里有、磁盘没有（``missing_files``）：返回给前端的 URL 必然 404，用户看到破图。

脚本只自动删「确认无人引用且已过宽限期」的磁盘文件，绝不自动删库里的行——
删行会让前端静默少一张图，必须由人确认后再处理。

宽限期（``--grace-hours``，默认 24h）是必需的：用户上传图片到真正发布笔记之间
可能停留很久，删掉正在编辑中的文件是不可接受的破坏。

用法：
    # 只报告（默认）
    python backend/scripts/cleanup_media_orphans.py --storage-root ./data/media

    # 删除超过 24h 且无人引用的文件
    python backend/scripts/cleanup_media_orphans.py --storage-root ./data/media --apply
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

DEFAULT_STORAGE_ROOT = os.getenv("APP_STORAGE_ROOT_DIR", "./data/media")
DEFAULT_PUBLIC_BASE_URL = os.getenv("APP_STORAGE_PUBLIC_BASE_URL", "/media")
DEFAULT_PG_DSN = os.getenv(
    "SPRING_DATASOURCE_URL",
    "postgresql://recsys:recsys123@localhost:5432/recsys",
).replace("jdbc:", "")
DEFAULT_GRACE_HOURS = 24

# 媒体引用面：笔记图片与用户头像。新增媒体字段时必须同步这里，
# 否则对应文件会被误判成无人引用而删除。
REFERENCE_SQL = """
SELECT url FROM note_image
UNION
SELECT avatar_url AS url FROM cc_user WHERE avatar_url IS NOT NULL
"""


@dataclass
class CleanupPlan:
    """清理计划：待删文件、失效引用、仍在宽限期内的新文件。"""

    orphan_files: list[str] = field(default_factory=list)
    missing_files: list[str] = field(default_factory=list)
    tolerated_new_files: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        """稳定排序后输出，便于比对两次巡检结果。"""
        return {
            "orphanFiles": sorted(self.orphan_files),
            "missingFiles": sorted(self.missing_files),
            "toleratedNewFiles": sorted(self.tolerated_new_files),
        }


def to_relative_paths(urls: Iterable[str | None], base_url: str) -> set[str]:
    """把数据库里的媒体 URL 换成存储相对路径集合。

    只接受以 ``base_url`` 开头的站内 URL：``http://cdn.example/x.png`` 这类外部
    头像不属于本地存储，若不排除会被当成「库里引用但磁盘没有」而误报。
    """
    base = base_url.rstrip("/")
    prefix = base + "/"
    relative: set[str] = set()
    for url in urls:
        if url is None:
            continue
        text = url.strip()
        if not text.startswith(prefix):
            continue
        key = text[len(prefix) :].lstrip("/")
        # 空 key 或带 .. 的路径一律忽略：非法值不该参与对账，更不该被用来删文件。
        if not key or ".." in key.split("/"):
            continue
        relative.add(key)
    return relative


def scan_storage(root: str | Path) -> dict[str, float]:
    """递归扫描存储目录，返回 {相对路径(用 / 分隔): mtime 秒}。

    统一用正斜杠：数据库里的 URL 永远是 / 分隔，Windows 上若用 os.sep 会导致
    同一个文件在两侧拼出不同字符串而被误判成孤儿。
    """
    base = Path(root)
    if not base.exists():
        return {}
    entries: dict[str, float] = {}
    for path in base.rglob("*"):
        if not path.is_file():
            continue
        relative = path.relative_to(base).as_posix()
        try:
            entries[relative] = path.stat().st_mtime
        except OSError:
            # 扫描期间被删除/无权限的文件跳过：它已经不在磁盘上，无需再清理。
            continue
    return entries


def plan_cleanup(
    disk: Mapping[str, float],
    referenced: set[str],
    *,
    now: float,
    grace_hours: float = DEFAULT_GRACE_HOURS,
) -> CleanupPlan:
    """对比磁盘与引用集合，产出清理计划。

    - 磁盘有、无引用、且 mtime 早于「now − 宽限期」→ ``orphan_files``（可删）；
    - 磁盘有、无引用、但在宽限期内 → ``tolerated_new_files``（可能是正在编辑）；
    - 有引用、磁盘无 → ``missing_files``（只报告，不自动改库）。
    """
    grace_seconds = max(0.0, grace_hours) * 3600.0
    cutoff = now - grace_seconds
    plan = CleanupPlan()
    for relative, mtime in disk.items():
        if relative in referenced:
            continue
        if mtime > cutoff:
            plan.tolerated_new_files.append(relative)
        else:
            plan.orphan_files.append(relative)
    for relative in referenced:
        if relative not in disk:
            plan.missing_files.append(relative)
    return plan


def apply_cleanup(plan: CleanupPlan, root: str | Path) -> dict[str, int]:
    """删除计划中的孤儿文件，返回 {deleted, failed}。

    单文件失败不中断整批（权限/占用是常态），但会计入 failed 让调用方知道
    这次清理并不完整；任何情况下都不会删除计划之外的文件。
    """
    base = Path(root)
    deleted = 0
    failed = 0
    for relative in plan.orphan_files:
        target = base / relative
        # 二次确认目标仍在存储根内：计划来自扫描结果，但路径拼接仍应设防。
        try:
            target.resolve().relative_to(base.resolve())
        except ValueError:
            failed += 1
            continue
        try:
            target.unlink()
            deleted += 1
        except OSError:
            failed += 1
    return {"deleted": deleted, "failed": failed}


def load_referenced(pg_dsn: str) -> set[str]:
    """从 PostgreSQL 读取全部媒体 URL（笔记图片 + 用户头像）。"""
    import psycopg2

    conn = psycopg2.connect(pg_dsn)
    try:
        with conn.cursor() as cur:
            cur.execute(REFERENCE_SQL)
            return {str(row[0]) for row in cur.fetchall() if row[0]}
    finally:
        conn.close()


def summarize(
    plan: CleanupPlan,
    *,
    scanned: int,
    referenced: int,
    applied: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    """组装输出摘要；``ok`` 只在没有待删孤儿且没有失效引用时为真。"""
    result: dict[str, Any] = {
        "scannedFiles": scanned,
        "referencedUrls": referenced,
        "plan": plan.to_dict(),
        "ok": not plan.orphan_files and not plan.missing_files,
    }
    if applied is not None:
        result["applied"] = dict(applied)
    return result


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：扫描 → 对账 → 按 flag 删除 → 输出 JSON 摘要。

    退出码：0=一致（或已清理干净）；1=存在未处理差异；2=执行异常。
    """
    parser = argparse.ArgumentParser(description="本地媒体孤儿清理")
    parser.add_argument("--storage-root", default=DEFAULT_STORAGE_ROOT)
    parser.add_argument("--public-base-url", default=DEFAULT_PUBLIC_BASE_URL)
    parser.add_argument("--pg-dsn", default=DEFAULT_PG_DSN)
    parser.add_argument(
        "--grace-hours",
        type=float,
        default=DEFAULT_GRACE_HOURS,
        help="无引用文件的最小保留时长，避免删掉正在编辑的上传",
    )
    parser.add_argument("--apply", action="store_true", help="真正删除孤儿文件")
    args = parser.parse_args(list(argv) if argv is not None else None)

    try:
        disk = scan_storage(args.storage_root)
        referenced = to_relative_paths(load_referenced(args.pg_dsn), args.public_base_url)
        plan = plan_cleanup(
            disk, referenced, now=time.time(), grace_hours=args.grace_hours
        )
        applied = None
        if args.apply:
            applied = apply_cleanup(plan, args.storage_root)
        summary = summarize(
            plan,
            scanned=len(disk),
            referenced=len(referenced),
            applied=applied,
        )
    except Exception as exc:  # noqa: BLE001 - CLI 边界统一转退出码
        print(f"cleanup failed: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(summary, ensure_ascii=False))
    if args.apply:
        # apply 之后剩下的差异只有「库里有、盘上没有」的失效引用，
        # 它们需要人工确认后改库，脚本不会自动处理。
        return 0 if not plan.missing_files else 1
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
