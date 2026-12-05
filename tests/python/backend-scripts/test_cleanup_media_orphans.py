"""媒体孤儿清理脚本（cleanup_media_orphans.py）的判定与删除契约测试。

清理是破坏性操作，因此重点锁定三件事：宽限期内的新文件绝不删、外部 URL 不参与
对账、删除范围永远不超出存储根。全部用例用 tmp_path 造真实文件，不连数据库。
"""

from __future__ import annotations

import os

import cleanup_media_orphans


def test_to_relative_paths_strips_base_and_ignores_external_urls():
    """测试点：只保留站内媒体路径，外部 URL 与非法路径必须丢弃。

    预置：混合站内 URL、外部 CDN 头像、空值与带 .. 的穿越路径；
    步骤：to_relative_paths；预期：只剩两条站内路径，外部与穿越值被忽略——
    否则外部头像会被误报成「库里引用但磁盘没有」。
    """
    urls = [
        "/media/2026/12/05/a.png",
        "/media/2026/12/06/b.webp",
        "https://cdn.example/avatar.png",
        None,
        "",
        "/media/../etc/passwd",
    ]

    relative = cleanup_media_orphans.to_relative_paths(urls, "/media")

    assert relative == {"2026/12/05/a.png", "2026/12/06/b.webp"}


def test_to_relative_paths_handles_trailing_slash_on_base():
    """测试点：publicBaseUrl 末尾带斜杠时不应拼出双斜杠路径。

    预置：base="/media/"；步骤：to_relative_paths；预期：结果与不带斜杠一致。
    """
    assert cleanup_media_orphans.to_relative_paths(
        ["/media/2026/12/05/a.png"], "/media/"
    ) == {"2026/12/05/a.png"}


def test_scan_storage_uses_forward_slashes(tmp_path):
    """测试点：扫描结果统一用 / 分隔，避免 Windows 上与数据库 URL 拼不出同一字符串。

    预置：创建 records/2026/12/05/a.png；步骤：scan_storage；
    预期：键为 "2026/12/05/a.png"（而非反斜杠形式）。
    """
    target = tmp_path / "2026" / "12" / "05" / "a.png"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"png")

    scanned = cleanup_media_orphans.scan_storage(tmp_path)

    assert list(scanned) == ["2026/12/05/a.png"]


def test_scan_storage_returns_empty_for_missing_root(tmp_path):
    """测试点：存储根不存在时应返回空集合而不是抛错（首次部署/未配置存储）。

    预置：不存在的目录；步骤：scan_storage；预期：空字典。
    """
    assert cleanup_media_orphans.scan_storage(tmp_path / "absent") == {}


def test_plan_cleanup_keeps_files_within_grace_period():
    """测试点：宽限期内的无引用文件必须容忍，不能删（可能正在编辑）。

    预置：now=100000，宽限 24h；一个 mtime=now-60s 的无引用文件；
    步骤：plan_cleanup；预期：进入 tolerated_new_files，不进 orphan_files。
    """
    now = 100_000.0
    disk = {"2026/12/05/new.png": now - 60}

    plan = cleanup_media_orphans.plan_cleanup(
        disk, set(), now=now, grace_hours=24
    )

    assert plan.orphan_files == []
    assert plan.tolerated_new_files == ["2026/12/05/new.png"]


def test_plan_cleanup_collects_old_orphans_and_missing_references():
    """测试点：超期孤儿进删除队列、库里引用但盘上没有的进失效清单。

    预置：一个 48h 前的无引用文件、一个被引用的文件、一条磁盘缺失的引用；
    步骤：plan_cleanup；预期：孤儿一条、失效一条，被引用文件不出现。
    """
    now = 200_000.0
    disk = {
        "2026/12/01/old.png": now - 48 * 3600,
        "2026/12/02/kept.png": now - 48 * 3600,
    }
    referenced = {"2026/12/02/kept.png", "2026/12/03/lost.png"}

    plan = cleanup_media_orphans.plan_cleanup(disk, referenced, now=now)

    assert plan.orphan_files == ["2026/12/01/old.png"]
    assert plan.missing_files == ["2026/12/03/lost.png"]
    assert "2026/12/02/kept.png" not in plan.orphan_files


def test_plan_cleanup_zero_grace_deletes_immediately():
    """测试点：宽限期为 0 时，无引用文件立即进入删除队列（显式 opt-in 的激进模式）。

    预置：mtime=now 的无引用文件；步骤：grace_hours=0；预期：进 orphan_files。
    """
    now = 300_000.0
    plan = cleanup_media_orphans.plan_cleanup(
        {"2026/12/05/x.png": now}, set(), now=now, grace_hours=0
    )

    assert plan.orphan_files == ["2026/12/05/x.png"]


def test_apply_cleanup_deletes_only_planned_files(tmp_path):
    """测试点：只删计划内文件，计划外的引用文件必须原样保留。

    预置：磁盘两个文件，计划只含其中一个；步骤：apply_cleanup；
    预期：deleted=1、失败 0，被引用文件仍存在。
    """
    orphan = tmp_path / "2026" / "12" / "01" / "old.png"
    kept = tmp_path / "2026" / "12" / "02" / "kept.png"
    for path in (orphan, kept):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")

    plan = cleanup_media_orphans.CleanupPlan(orphan_files=["2026/12/01/old.png"])
    result = cleanup_media_orphans.apply_cleanup(plan, tmp_path)

    assert result == {"deleted": 1, "failed": 0}
    assert not orphan.exists()
    assert kept.exists()


def test_apply_cleanup_counts_missing_file_as_failure(tmp_path):
    """测试点：计划内的文件若在删除前已消失，计入 failed 而不是崩掉。

    预置：计划引用一个不存在的相对路径；步骤：apply_cleanup；
    预期：deleted=0、failed=1（让调用方知道这次清理不完整）。
    """
    plan = cleanup_media_orphans.CleanupPlan(orphan_files=["2026/12/01/gone.png"])

    result = cleanup_media_orphans.apply_cleanup(plan, tmp_path)

    assert result == {"deleted": 0, "failed": 1}


def test_apply_cleanup_rejects_path_escape(tmp_path):
    """测试点：计划里的越界路径必须被拒绝，绝不能删到存储根之外。

    预置：计划含 "../outside.png"；步骤：apply_cleanup；
    预期：failed=1 且外部文件仍存在。
    """
    outside = tmp_path.parent / "outside.png"
    outside.write_bytes(b"important")

    plan = cleanup_media_orphans.CleanupPlan(orphan_files=["../outside.png"])
    result = cleanup_media_orphans.apply_cleanup(plan, tmp_path)

    assert result == {"deleted": 0, "failed": 1}
    assert outside.exists()
    os.remove(outside)


def test_summarize_marks_missing_files_as_not_ok():
    """测试点：存在失效引用时 ok 必须为 False，调度器据此告警。

    预置：plan 含 missing_files；步骤：summarize；预期：ok=False 且计数正确。
    """
    plan = cleanup_media_orphans.CleanupPlan(missing_files=["2026/12/03/lost.png"])

    summary = cleanup_media_orphans.summarize(plan, scanned=1, referenced=2)

    assert summary["ok"] is False
    assert summary["scannedFiles"] == 1
    assert summary["referencedUrls"] == 2
    assert summary["plan"]["missingFiles"] == ["2026/12/03/lost.png"]
