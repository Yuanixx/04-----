"""import_common 纯函数回归测试。

测试通过同目录 ``conftest.py`` 从 ``backend/scripts`` 导入共享工具，仅使用内存输入，
不连接 PostgreSQL/Redis。覆盖字段清洗、性别编码、标签解析和进程内 ID 映射的边界行为，
防止空白/缺失值、超长字段、非法格式与并发映射顺序变化破坏导入脚本的确定性输出。
"""

from __future__ import annotations

import math

import pandas as pd
import pytest

import import_common
from import_common import IdMapper, clean_text, map_gender, parse_tag_list


def test_clean_text_normalizes_whitespace_and_truncates():
    """测试点：clean_text 应剥离首尾空白、按 max_len 截断并对缺失值返回空串。

    预置：None/pandas NaN/pd.NA/数字/带空白中文/超长中英文等七种输入；步骤：
    逐一调用并比对精确输出；预期：缺失值得 ""、数字转字符串、内部空格保留、
    中英文均按字符数截断且不抛错。保证写库字段与前端展示契约一致。
    """
    assert clean_text(None) == ""
    assert clean_text(float("nan")) == ""
    assert clean_text(pd.NA) == ""
    assert clean_text(123) == "123"
    assert clean_text("  你好 world  ") == "你好 world"
    assert clean_text("abcdef", max_len=3) == "abc"
    assert clean_text("中文内容", max_len=3) == "中文内"


def test_map_gender_normalizes_common_encodings():
    """测试点：map_gender 应把各数据集常见性别编码统一映射到三值枚举。

    预置：男/女各六种写法（大小写、中英文、1/0 数字约定）与六种未识别值；
    步骤：逐值调用并归类断言；预期：已知写法精确映射 MALE/FEMALE，未识别值
    一律 UNKNOWN。防止空值或新来源写法被错误落成确定性别，偏移画像特征分布。
    """
    male_variants = ["M", "m", "MALE", "male", "男", "1"]
    female_variants = ["F", "f", "FEMALE", "female", "女", "0"]
    for value in male_variants:
        assert map_gender(value) == "MALE"
    for value in female_variants:
        assert map_gender(value) == "FEMALE"
    for value in [None, float("nan"), "", "U", "unknown", "3", "保密"]:
        assert map_gender(value) == "UNKNOWN"


def test_parse_tag_list_handles_lists_json_and_hash_text():
    """测试点：parse_tag_list 应把五种常见标签形态解析为去空白、截断的确定列表。

    预置：None/空串/含空白元素的列表/单双引号 JSON/'#' 分段文本/脏文本/超长
    标签列；步骤：逐一解析并比对精确输出；预期：空输入得空列表、列表元素被
    strip、JSON 反序列化生效、'#' 分段正确、非列表脏文本整体成为单标签、超过
    10 个的标签被截断。防止空标签残留与超长标签列膨胀标签表。
    """
    assert parse_tag_list(None) == []
    assert parse_tag_list("") == []
    assert parse_tag_list(["a", " b ", "  "]) == ["a", "b"]
    assert parse_tag_list("['a', 'b']") == ["a", "b"]
    assert parse_tag_list('["a", "b"]') == ["a", "b"]
    assert parse_tag_list("#a#b#") == ["a", "b"]
    assert parse_tag_list("a # b") == ["a", "b"]
    assert parse_tag_list(123) == ["123"]
    long_dirty = "#".join(f"t{i}" for i in range(20))
    assert parse_tag_list(long_dirty) == [f"t{i}" for i in range(10)]
    assert parse_tag_list("not a list") == ["not a list"]


def test_id_mapper_allocates_sequential_ids_from_offset():
    """测试点：IdMapper 应从 offset 起连续分配新 ID 且同键幂等。

    预置：offset=10000 的空映射器；步骤：映射两个键、重复映射首键、检查
    len/contains、修改 mapped_new_ids 副本后继续映射第三键；预期：ID 连续
    （10000/10001/10002）、重复映射返回原值、副本修改不污染内部状态。防止
    哈希随机化导致批次间主键漂移。
    """
    mapper = IdMapper(10000)
    assert mapper.map("user-1") == 10000
    assert mapper.map("user-2") == 10001
    assert mapper.map("user-1") == 10000
    assert len(mapper) == 2
    assert "user-1" in mapper
    assert "user-9" not in mapper

    snapshot = mapper.mapped_new_ids
    snapshot.add(999999)
    assert 999999 not in mapper.mapped_new_ids
    assert mapper.map("user-3") == 10002
    assert len(mapper) == 3


def test_id_mapper_accepts_non_string_keys():
    """测试点：IdMapper 对数值/字符串键的哈希等价性应符合 Python dict 语义。

    预置：offset=7 的空映射器；步骤：依次映射整数 1、字符串 "1"、浮点 1.0；
    预期：1 与 1.0 共享同一映射（dict 哈希相等），"1" 是独立新映射，总长度
    为 2。防止类型不一致时同一实体被分配两个主键破坏外键关联。
    """
    mapper = IdMapper(7)
    assert mapper.map(1) == 7
    assert mapper.map("1") == 8
    assert mapper.map(1.0) == 7
    assert len(mapper) == 2
    assert 1 in mapper
    assert 1.0 in mapper
    assert "1" in mapper


def test_id_mapper_mapping_is_serializable_round_trip():
    """测试点：经 JSON 序列化中间态重建的映射器应与原映射器结果一致。

    预置：已映射 a/b/c 的源映射器与其 JSON 快照重建的目标映射器；步骤：对
    同一批旧键分别取新 ID 并比较长度；预期：逐键相等。防止把进程内映射误当
    持久化映射，重跑导入时主键漂移。
    """
    import json

    source = IdMapper(500)
    for key in ["a", "b", "c"]:
        source.map(key)
    restored = IdMapper(500)
    restored._map = json.loads(json.dumps(source._map))
    restored._next = source._next
    for key in ["a", "b", "c"]:
        assert restored.map(key) == source.map(key)
    assert math.isclose(len(restored), len(source))


def test_load_hot_score_weights_rejects_missing_keys(tmp_path, monkeypatch):
    """测试点：契约缺少任一必需键时应 fail-fast 并指名缺失键。

    预置：仅含 like/comment/collect（缺 share）的契约文件；步骤：monkeypatch
    契约路径后调用加载；预期：抛出消息含 "share" 的 ValueError。防止静默使用
    过期权重导致热榜口径漂移。
    """
    import json

    contract = tmp_path / "hot-score-v1.json"
    contract.write_text(
        json.dumps({"weights": {"like": 1, "comment": 2, "collect": 3}}),
        encoding="utf-8",
    )
    monkeypatch.setattr(import_common, "HOT_SCORE_CONTRACT", contract)

    with pytest.raises(ValueError, match="share"):
        import_common.load_hot_score_weights()


def test_load_hot_score_weights_accepts_full_contract(tmp_path, monkeypatch):
    """测试点：完整契约应返回全部键并统一转为 float。

    预置：包含 like/comment/collect/share 四键（整数值）的契约文件；步骤：
    monkeypatch 契约路径后加载；预期：返回与 TS 侧 HotScoreWeights 一致的
    float 字典。锁定跨语言权重契约。
    """
    import json

    contract = tmp_path / "hot-score-v1.json"
    contract.write_text(
        json.dumps(
            {"weights": {"like": 1, "comment": 2, "collect": 3, "share": 2}}
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(import_common, "HOT_SCORE_CONTRACT", contract)

    assert import_common.load_hot_score_weights() == {
        "like": 1.0,
        "comment": 2.0,
        "collect": 3.0,
        "share": 2.0,
    }
