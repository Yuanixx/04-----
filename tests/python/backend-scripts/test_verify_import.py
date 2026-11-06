"""verify_import 返回码与 CLI 退出码的防回归测试。

pytest 的 ``monkeypatch`` fixture 注入假 PG/Redis 连接，不连接外部服务；
断言孤立外键存在时函数返回 1、无错误时返回 0，且 CLI 以相同状态码退出。
"""

from __future__ import annotations

import runpy

import pytest

import verify_import


class FakeCursor:
    """按 SQL 关键字路由预置计数的假游标。

    verify_import 的统计全部走 ``fetchone`` 单值查询，因此这里不需要真实结果集，
    只需保证"同一条 SQL 永远拿到同一个计数"，返回码断言才稳定。
    """

    def __init__(self, counts: dict[str, int]):
        """初始化关键字到计数的映射。

        Args:
            counts: SQL 关键字类别（如 ``orphan_notes``）到预期计数的映射；
                缺省类别一律按 0 处理，模拟"该检查项无异常行"。

        Note:
            仅保存映射，不建立任何外部连接。
        """
        self.counts = counts
        self._index = 0

    def execute(self, sql: str, params=None):
        """根据 SQL 文本特征选中对应类别的计数，供后续 ``fetchone`` 返回。

        Args:
            sql: 待执行的完整 SQL 文本；匹配顺序即 verify_import 的检查顺序，
                更具体的关键字（如 ``LEFT JOIN cc_user``）必须先于宽泛关键字判断。
            params: 兼容 psycopg2 签名的占位参数，本假实现忽略。

        Returns:
            None。副作用是写入内部状态 ``_value``。
        """
        # 按 SQL 关键字返回预置计数；默认 0。
        if "LEFT JOIN cc_user" in sql:
            self._value = self.counts.get("orphan_notes", 0)
        elif "LEFT JOIN note" in sql:
            self._value = self.counts.get("orphan_comments", 0)
        elif "DISTINCT note_id" in sql:
            self._value = self.counts.get("tagged_notes", 0)
        elif "DISTINCT user_id" in sql:
            self._value = self.counts.get("active_users", 0)
        elif "FROM note" in sql:
            self._value = self.counts.get("total_notes", 0)
        elif "FROM cc_user" in sql:
            self._value = self.counts.get("total_users", 0)
        else:
            self._value = self.counts.get("table_count", 0)

    def fetchone(self):
        """返回最近一次 ``execute`` 选中的单值元组。

        Returns:
            tuple: ``(计数,)`` 形式，与 verify_import 中 ``SELECT count(*)`` 的
            取值方式保持一致。
        """
        return (self._value,)


class FakeConn:
    """提供 ``cursor()`` 与上下文管理器协议的假 PG 连接。

    verify_import 以 ``with get_pg_conn() as conn`` 方式使用连接，因此必须实现
    ``__enter__/__exit__``；不模拟事务语义，因为被测代码只读不写。
    """

    def __init__(self, counts: dict[str, int]):
        """保存计数映射并透传给每次新建的游标。

        Args:
            counts: 与 :class:`FakeCursor` 相同的关键字计数映射。
        """
        self.counts = counts

    def cursor(self):
        """创建绑定当前计数映射的假游标。

        Returns:
            FakeCursor: 每次调用返回新实例，模拟真实 cursor 生命周期。
        """
        return FakeCursor(self.counts)

    def __enter__(self):
        """进入 with 块，返回连接自身。

        Returns:
            FakeConn: 自身，与 psycopg2 连接的用法一致。
        """
        return self

    def __exit__(self, *args):
        """退出 with 块；假连接无需关闭动作，返回 False 保持异常默认传播。

        Args:
            *args: Python 自动传入的 exc_type/exc_value/traceback。

        Returns:
            False: 不抑制异常，让被测代码的异常路径照常触发。
        """
        return False


class FakeRedis:
    """返回固定键集合的假 Redis 客户端。

    只需满足 verify_import 对"向量键/统计键存在性"的检查：zcard 恒为 1 表示
    热榜 ZSet 非空，keys 返回两类代表性前缀，避免触发"缓存缺失"分支。
    """

    def __init__(self):
        """初始化固定键列表；无外部状态。"""
        self._keys = []

    def zcard(self, key):
        """恒返回 1，表示任意 ZSet 键都视为非空。

        Args:
            key: 被查询的 Redis 键名，本假实现忽略具体值。

        Returns:
            int: 固定值 1。
        """
        return 1

    def keys(self, pattern):
        """返回覆盖向量键与笔记统计键两个前缀的固定键列表。

        Args:
            pattern: 匹配模式，本假实现忽略。

        Returns:
            list[str]: 预置键名列表。
        """
        return ["rec:vector:user:1", "note:1:stats"]

    def __enter__(self):
        """进入 with 块，返回客户端自身。

        Returns:
            FakeRedis: 自身。
        """
        return self

    def __exit__(self, *args):
        """退出 with 块；无真实资源需要释放。

        Args:
            *args: exc_type/exc_value/traceback。

        Returns:
            False: 不抑制异常。
        """
        return False


def test_verify_import_returns_zero_when_no_orphan_foreign_keys(monkeypatch):
    """测试点：verify_import 在所有外键检查均为 0 时应返回 0。

    预置：假 PG 连接全部计数缺省为 0、假 Redis 键齐全；步骤：monkeypatch 替换
    两个连接工厂后调用 ``verify_import()``；预期：返回值恰为 0（进程退出码的
    唯一来源），且不因 Redis 检查误报。
    """
    monkeypatch.setattr(verify_import, "get_pg_conn", lambda: FakeConn({}))
    monkeypatch.setattr(verify_import, "get_redis_conn", lambda: FakeRedis())

    assert verify_import.verify_import() == 0


def test_verify_import_returns_one_when_orphan_notes_exist(monkeypatch):
    """测试点：verify_import 在存在孤立笔记（note.user_id 无主）时应返回 1。

    预置：假游标对 ``LEFT JOIN cc_user`` 类查询返回计数 3；步骤：注入该假连接
    并执行检查；预期：返回 1，证明孤立笔记是独立的失败维度，不被其他零值
    检查稀释。
    """
    monkeypatch.setattr(
        verify_import,
        "get_pg_conn",
        lambda: FakeConn({"orphan_notes": 3}),
    )
    monkeypatch.setattr(verify_import, "get_redis_conn", lambda: FakeRedis())

    assert verify_import.verify_import() == 1


def test_verify_import_returns_one_when_orphan_comments_exist(monkeypatch):
    """测试点：verify_import 在存在孤立评论（comment.note_id 无主）时应返回 1。

    预置：假游标仅对 ``LEFT JOIN note`` 类查询返回计数 2；步骤：注入假连接并
    执行检查；预期：返回 1，验证评论维度的孤立外键同样能阻断导入验收。
    """
    monkeypatch.setattr(
        verify_import,
        "get_pg_conn",
        lambda: FakeConn({"orphan_comments": 2}),
    )
    monkeypatch.setattr(verify_import, "get_redis_conn", lambda: FakeRedis())

    assert verify_import.verify_import() == 1


def test_verify_import_cli_exit_code_matches_return_value(monkeypatch):
    """测试点：CLI 入口在数据健康时应以退出码 0 结束。

    预置：在 import_common 上 patch 连接工厂（CLI 以 __main__ 重跑模块会重新
    执行 from-import，必须 patch 来源模块）；步骤：runpy 以 ``__main__`` 真实
    路径重跑 verify_import 并捕获 SystemExit；预期：退出码与函数返回值一致
    （0），保证 CI 门禁语义不漂移。
    """
    # CLI 以 __main__ 重新执行模块，会重新执行 from import_common import ...，
    # 因此必须 patch import_common 上的连接工厂，而不是已导入模块的属性。
    import import_common

    monkeypatch.setattr(import_common, "get_pg_conn", lambda: FakeConn({}))
    monkeypatch.setattr(import_common, "get_redis_conn", lambda: FakeRedis())

    # 真实 CLI 路径：sys.exit(verify_import()) 应退出 0。
    with pytest.raises(SystemExit) as excinfo:
        runpy.run_path(verify_import.__file__, run_name="__main__")
    assert excinfo.value.code == 0


def test_verify_import_cli_exits_one_on_orphan_foreign_keys(monkeypatch):
    """测试点：CLI 入口在存在孤立外键时应以退出码 1 结束。

    预置：import_common 的 PG 工厂返回含 1 条孤立笔记的假连接；步骤：runpy
    以 ``__main__`` 重跑模块捕获 SystemExit；预期：退出码为 1，使流水线能够
    以非零状态失败而不是静默通过。
    """
    import import_common

    monkeypatch.setattr(
        import_common,
        "get_pg_conn",
        lambda: FakeConn({"orphan_notes": 1}),
    )
    monkeypatch.setattr(import_common, "get_redis_conn", lambda: FakeRedis())

    with pytest.raises(SystemExit) as excinfo:
        runpy.run_path(verify_import.__file__, run_name="__main__")
    assert excinfo.value.code == 1