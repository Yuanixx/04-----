"""export_behavior_events 连接串拼接纯函数回归测试。

测试通过同目录 ``conftest.py`` 从 ``backend/scripts`` 导入导出工具，仅验证
``build_dsn`` 的优先级与拼接规则，不连接数据库。覆盖显式 URL、user/password 组合与
环境变量兜底，防止连接串拼接顺序被改动导致导出脚本误连到错误实例。
"""

from __future__ import annotations

from export_behavior_events import build_dsn


def test_build_dsn_prefers_explicit_url_over_user_and_env(monkeypatch):
    """测试点：build_dsn 在三种来源并存时应按 显式URL > user/password > 环境变量 优先。

    预置：PG_USER/PG_PASSWORD/PG_DSN 环境变量全部就位；步骤：分别以显式 URL、
    仅 user/password、无参三种方式调用；预期：显式 URL 原样返回，user/password
    拼到本地默认库，无参时落到环境变量连接串。防止拼接顺序调整后显式配置被
    环境变量覆盖，导出行为静默指向错误数据库。
    """
    monkeypatch.setenv("PG_USER", "env_user")
    monkeypatch.setenv("PG_PASSWORD", "env_pass")
    monkeypatch.setenv("PG_DSN", "postgresql://env:env@remote:9999/envdb")
    assert build_dsn(db_url="postgresql://explicit@host:5432/explicitdb") == (
        "postgresql://explicit@host:5432/explicitdb"
    )
    assert build_dsn(db_user="u", db_password="p") == (
        "postgresql://u:p@localhost:5432/recsys"
    )
    assert build_dsn() == "postgresql://env_user:env_pass@localhost:5432/recsys"


def test_build_dsn_falls_back_to_pg_dsn_when_user_unset(monkeypatch):
    """测试点：仅设置 PG_DSN 时应原样复用环境连接串而不拼接默认值。

    预置：清除 PG_USER/PG_PASSWORD，PG_DSN 指向远端实例；步骤：无参调用
    build_dsn；预期：返回值与 PG_DSN 完全一致。防止远端连接串被 user/password
    分支或 localhost 默认 DSN 覆盖，导致导出数据落错库。
    """
    monkeypatch.delenv("PG_USER", raising=False)
    monkeypatch.delenv("PG_PASSWORD", raising=False)
    monkeypatch.setenv("PG_DSN", "postgresql://env:env@remote:9999/envdb")
    assert build_dsn() == "postgresql://env:env@remote:9999/envdb"


def test_build_dsn_omits_empty_password_and_defaults_from_import_common(monkeypatch):
    """测试点：密码缺省时 DSN 不应出现空密码段，且默认值应来自 import_common。

    预置：清除全部相关环境变量；步骤：分别以 仅用户名、全缺省、显式空 URL +
    user/password 三种组合调用；预期：仅用户名时拼出无冒号密码的 DSN，全缺省
    时回退到 import_common 默认连接串，空字符串 URL 视同未提供。防止非法
    连接串与默认值来源漂移。
    """
    monkeypatch.delenv("PG_USER", raising=False)
    monkeypatch.delenv("PG_PASSWORD", raising=False)
    monkeypatch.delenv("PG_DSN", raising=False)
    assert build_dsn(db_user="u") == "postgresql://u@localhost:5432/recsys"
    assert build_dsn() == "postgresql://recsys:recsys123@localhost:5432/recsys"
    assert build_dsn(db_url="", db_user="u", db_password="p") == (
        "postgresql://u:p@localhost:5432/recsys"
    )
