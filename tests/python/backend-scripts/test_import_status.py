"""未验证旧导入器和批量编排退出码的防回归测试。

pytest 的 ``tmp_path``、``monkeypatch`` fixture 分别提供隔离文件布局和阶段执行替身；
测试不连接数据库或网络，仅在临时目录创建最小 parquet。断言危险导入默认拒绝、官方
嵌套 schema 不会误写、默认注册表排除旧骨架，以及非冒烟阶段失败最终返回非零。
"""

from __future__ import annotations

import pandas as pd
import pytest

import import_qilin
import import_kuaisar
import run_all_imports


def test_qilin_backend_import_refuses_unvalidated_path_by_default(tmp_path):
    """测试点：Qilin 导入器在默认配置下应拒绝写库并以状态码 2 报告不支持。

    预置：空临时数据目录；步骤：先直接调用 import_qilin，再走 CLI main；
    预期：前者抛 QilinImportUnsupportedError（消息含"默认禁止写库"），后者
    返回 2。防止未验证的旧导入路径被误触发污染数据库。
    """
    with pytest.raises(import_qilin.QilinImportUnsupportedError, match="默认禁止写库"):
        import_qilin.import_qilin(tmp_path)
    assert import_qilin.main(["--data-dir", str(tmp_path)]) == 2


def test_qilin_backend_import_rejects_official_nested_schema_before_db_writes(tmp_path):
    """测试点：官方嵌套 schema 应在数据库连接前被拒绝，即使显式放行旧扁平映射。

    预置：tmp_path 下构造含 rec_result_details_with_idx 嵌套列的最小 parquet；
    步骤：以 allow_legacy_flat=True 调用导入；预期：抛出消息含"官方嵌套 schema"
    的 QilinImportUnsupportedError。防止旧扁平字段映射误接收新 schema 产生
    错位数据。
    """
    train = tmp_path / "recommendation_train"
    train.mkdir()
    pd.DataFrame(
        [
            {
                "user_idx": 1,
                "rec_result_details_with_idx": [{"note_idx": 10, "click": 1}],
            }
        ]
    ).to_parquet(train / "part.parquet", index=False)

    with pytest.raises(
        import_qilin.QilinImportUnsupportedError, match="官方嵌套 schema"
    ):
        import_qilin.import_qilin(tmp_path, allow_legacy_flat=True)


def test_kuaisar_backend_import_refuses_empty_or_official_layout(tmp_path):
    """测试点：KuaiSAR 导入器在缺少旧版 CSV 时应拒绝执行且 CLI 返回 2。

    预置：空临时目录；步骤：直接调用 import_kuaisar 后再走 CLI；预期：抛出
    KuaiSARImportUnsupportedError（消息含 "KuaiSAR_data.csv"）、CLI 返回 2。
    """
    with pytest.raises(
        import_kuaisar.KuaiSARImportUnsupportedError, match="KuaiSAR_data.csv"
    ):
        import_kuaisar.import_kuaisar(tmp_path)
    assert import_kuaisar.main(["--data-dir", str(tmp_path)]) == 2


def test_default_phase_registry_excludes_unvalidated_legacy_skeletons():
    """测试点：批量编排注册表默认不应包含未验证的旧导入骨架。

    预置：run_all_imports.PHASE_SCRIPTS 已加载；步骤：汇总全部阶段的脚本名；
    预期：import_qilin.py 与 import_kuaisar.py 均不在其中，防止 ``--all``
    意外触发不可信写库。
    """
    registered_scripts = {
        script
        for phase in run_all_imports.PHASE_SCRIPTS.values()
        for _, script, _ in phase
    }
    assert "import_qilin.py" not in registered_scripts
    assert "import_kuaisar.py" not in registered_scripts


def test_run_all_returns_nonzero_when_a_non_smoke_phase_fails(monkeypatch):
    """测试点：``--all`` 编排在非冒烟阶段失败时应汇总失败且继续执行后续阶段。

    预置：monkeypatch 替换 run_phase，仅令 ``2_dev`` 返回 1 并记录调用序列；
    步骤：以 --all --dry-run 运行 main；预期：最终返回 1 且调用序列包含后续
    的 ``3_scale``（失败不中断编排，由退出码统一上报）。
    """
    calls: list[str] = []

    def fake_run_phase(phase: str, dry_run: bool = False):
        """记录阶段调用，并仅令 ``2_dev`` 失败；不启动任何子进程。"""
        calls.append(phase)
        return 1 if phase == "2_dev" else 0

    monkeypatch.setattr(run_all_imports, "run_phase", fake_run_phase)
    assert run_all_imports.main(["--all", "--dry-run"]) == 1
    assert "3_scale" in calls
