"""populate_* 脚本与对应 import_* 脚本的 ID 分区一致性防回归测试。

测试通过同目录 ``conftest.py`` 从 ``backend/scripts`` 导入脚本，只比较模块常量，
不连接数据库/网络。分区偏移一旦与导入脚本不一致，行为/搜索事件会落入其他数据源
分区造成主键污染，因此用断言锁死两侧常量相等。
"""

from __future__ import annotations

import import_kuairec
import import_kuairand
import import_kuaisar
import import_qilin
import populate_behavior_event
import populate_search_query


def test_behavior_event_kuairec_partition_matches_import_kuairec():
    """测试点：行为事件回填的 KuaiRec 分区偏移应与导入脚本完全一致。

    预置：populate_behavior_event 与 import_kuairec 均已导入；步骤：比较
    USER_OFFSET/NOTE_OFFSET 两侧常量；预期：逐项相等，防止回填事件落入其他
    数据源分区造成主键污染。
    """
    assert populate_behavior_event.USER_OFFSET == import_kuairec.USER_OFFSET
    assert populate_behavior_event.NOTE_OFFSET == import_kuairec.NOTE_OFFSET


def test_behavior_event_kuairand_partition_matches_import_kuairand():
    """测试点：行为回填的 KuaiRand 专用偏移应与导入脚本完全一致。

    预置：populate_behavior_event 与 import_kuairand 均已导入；步骤：比较
    KUAIRAND_USER_OFFSET/KUAIRAND_NOTE_OFFSET 与导入侧常量；预期：逐项相等。
    """
    assert populate_behavior_event.KUAIRAND_USER_OFFSET == import_kuairand.USER_OFFSET
    assert populate_behavior_event.KUAIRAND_NOTE_OFFSET == import_kuairand.NOTE_OFFSET


def test_search_query_kuaisar_partition_matches_import_kuaisar():
    """测试点：搜索查询回填的 KuaiSAR 分区应与导入脚本一致。

    预置：两侧模块已导入；步骤：比较 USER_OFFSET_KUAISAR/NOTE_OFFSET_KUAISAR
    与 import_kuaisar 对应常量；预期：完全相等。
    """
    assert populate_search_query.USER_OFFSET_KUAISAR == import_kuaisar.USER_OFFSET
    assert populate_search_query.NOTE_OFFSET_KUAISAR == import_kuaisar.NOTE_OFFSET


def test_search_query_qilin_partition_matches_import_qilin():
    """测试点：搜索查询回填的 Qilin 分区应与导入脚本一致。

    预置：两侧模块已导入；步骤：比较 USER_OFFSET_QILIN/NOTE_OFFSET_QILIN 与
    import_qilin 对应常量；预期：完全相等。
    """
    assert populate_search_query.USER_OFFSET_QILIN == import_qilin.USER_OFFSET
    assert populate_search_query.NOTE_OFFSET_QILIN == import_qilin.NOTE_OFFSET


def test_kuairand_and_kuairec_partitions_do_not_overlap():
    """测试点：不同数据源的分区偏移彼此不得重叠。

    预置：KuaiRand 与 KuaiRec 两侧常量均已加载；步骤：交叉比较用户/笔记偏移；
    预期：互不相等。重叠会把两个数据源的同一数字 ID 映射到同一主键上。
    """
    assert populate_behavior_event.KUAIRAND_USER_OFFSET != import_kuairec.USER_OFFSET
    assert populate_behavior_event.KUAIRAND_NOTE_OFFSET != import_kuairec.NOTE_OFFSET
