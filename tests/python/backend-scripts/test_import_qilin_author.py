"""import_qilin.py 关注行作者 ID 校验回归测试。

``_resolve_author_id`` 负责把旧扁平契约的 author_id 解析为已映射新 ID：NaN/0/未映射
来源必须返回 None（由调用方过滤），绝不能给脏值分配虚假用户映射。测试只依赖
``IdMapper`` 内存映射，不连接数据库。
"""

from __future__ import annotations

import pandas as pd
import pytest

from import_common import IdMapper
from import_qilin import _resolve_author_id


@pytest.fixture
def mapper() -> IdMapper:
    """预映射三个外部用户 ID，模拟 notes/rec 阶段已登记的作者与用户。"""
    m = IdMapper(offset=90000)
    for uid in (1, 2, 3):
        m.map(uid)
    return m


def test_author_id_nan_returns_none_without_fake_mapping(mapper):
    """测试点：NaN author_id 应返回 None 且不占用新 ID 配额。

    预置：已映射 3 个用户的 IdMapper；步骤：分别传 float('nan') 与 pd.NA 解析；
    预期：均返回 None 且映射器长度保持 3。防止脏值被分配虚假用户污染分区。
    """
    assert _resolve_author_id(float("nan"), mapper) is None
    assert _resolve_author_id(pd.NA, mapper) is None
    assert len(mapper) == 3


def test_author_id_zero_or_missing_returns_none(mapper):
    """测试点：0/None 缺省值不得触发新用户映射。

    预置：已映射 3 个用户的 IdMapper；步骤：分别传 0 与 None；预期：返回 None
    且长度不变，避免生成指向错误实体的关注关系。
    """
    assert _resolve_author_id(0, mapper) is None
    assert _resolve_author_id(None, mapper) is None
    assert len(mapper) == 3


def test_author_id_not_in_mapper_returns_none(mapper):
    """测试点：未登记的来源 ID 应返回 None 而不是动态分配新 ID。

    预置：来源 999 未在 fixture 中 map；步骤：解析该 ID；预期：返回 None 且
    映射器长度仍为 3（只读校验，无副作用）。
    """
    assert _resolve_author_id(999, mapper) is None
    assert len(mapper) == 3


def test_author_id_mapped_returns_stable_new_id(mapper):
    """测试点：已映射来源应稳定返回既有新 ID，重复解析不产生副作用。

    预置：来源 2 已映射到 90001；步骤：连续解析两次；预期：两次均为 90001 且
    映射器长度不变（幂等）。
    """
    assert _resolve_author_id(2, mapper) == 90001
    assert _resolve_author_id(2, mapper) == 90001
    assert len(mapper) == 3


def test_author_id_unparseable_string_returns_none(mapper):
    """测试点：无法转 int 的字符串脏值应返回 None 而非抛异常中断导入。

    预置：'nan' 与 'not-a-number' 两个脏值；步骤：逐一解析；预期：均返回 None
    且映射器长度不变，导入主流程不被脏数据打断。
    """
    assert _resolve_author_id("nan", mapper) is None
    assert _resolve_author_id("not-a-number", mapper) is None
    assert len(mapper) == 3
