"""下载脚本失败传播测试；外部命令均由 monkeypatch 隔离。"""

from __future__ import annotations

from scripts import download_datasets


def test_download_cli_returns_nonzero_when_a_task_fails(tmp_path, monkeypatch):
    """测试点：任一下载任务返回非零码时 CLI 应聚合为失败码 1。

    预置：wave 1 注入恒返回 7 的假任务，其余波次为空；步骤：以 --wave 1 运行
    main；预期：返回 1 而非任务原始码。锁定"失败必须可见"的调度契约。
    """

    def failed_download():
        """模拟下载器以非零进程码失败，不产生文件或网络副作用。"""
        return 7

    monkeypatch.setattr(download_datasets, "ROOT", tmp_path)
    monkeypatch.setattr(
        download_datasets, "WAVE_MAP", {1: [failed_download], 2: [], 3: []}
    )
    assert download_datasets.main(["--wave", "1"]) == 1


def test_download_cli_returns_nonzero_when_a_task_raises(tmp_path, monkeypatch):
    """测试点：任务抛异常时 CLI 不得吞错并误报成功。

    预置：wave 1 注入抛 RuntimeError 的假任务；步骤：以 --wave 1 运行 main；
    预期：返回失败码 1。异常路径与非零码路径同样必须聚合上报。
    """

    def broken_download():
        """模拟下载器在执行中抛异常，验证调度器的失败聚合路径。"""
        raise RuntimeError("fixture failure")

    monkeypatch.setattr(download_datasets, "ROOT", tmp_path)
    monkeypatch.setattr(
        download_datasets, "WAVE_MAP", {1: [broken_download], 2: [], 3: []}
    )
    assert download_datasets.main(["--wave", "1"]) == 1


def test_archive_download_propagates_extraction_failure(tmp_path, monkeypatch):
    """测试点：归档解压失败码应原样向调用方传播。

    预置：_run 依次返回 0（下载成功）与 9（解压失败）；步骤：调用
    download_kuairs；预期：返回 9。防止解压失败被吞后留下半成品数据目录。
    """
    return_codes = iter([0, 9])
    monkeypatch.setattr(download_datasets, "ROOT", tmp_path)
    monkeypatch.setattr(
        download_datasets, "_run", lambda *args, **kwargs: next(return_codes)
    )
    assert download_datasets.download_kuairs() == 9
