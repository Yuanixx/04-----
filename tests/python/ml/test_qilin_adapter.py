"""Qilin 嵌套事件适配器测试：校验去重、确定性及质量报告副作用。

被测对象：ml/scripts/dataset_import 的 Qilin 适配器
（_qilin_frame_to_events、_import_qilin_xhs_with_quality）及其下游
合同 baseline_data.validate_interactions / build_feature_frame。

体系位置：ML 合同测试层。适配器是离线训练数据的唯一入口，这里锁住
输出 schema、行序与统计口径，防止上游数据格式变化悄悄改变训练样本
语义而不触发任何告警。

依赖与 mock 边界：合成 DataFrame 直接构造嵌套事件，不需要 pyarrow、
网络或真实数据集；ArrowLike 只模拟 pyarrow Scalar 的 as_py 解包。
真实 parquet 用例按固定本机路径 opt-in，缺数据自动 skip。

关键设计决策：断言精确到行顺序与具体计数值（而非集合比较），因为
事件顺序决定按时间切分的归属；确定性用例要求两次转换逐位相等。

运行方式：``pytest tests/python/ml/test_qilin_adapter.py``；真实数据
用例仅在 QILIN_REAL_ROOT 指向的目录存在时执行。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from scripts import baseline_data
from scripts.baseline_data import (
    INTERACTION_COLUMNS,
    OPTIONAL_INTERACTION_LABEL_COLUMNS,
    OPTIONAL_REQUEST_COLUMN,
    build_feature_frame,
    validate_interactions,
)
from scripts.dataset_import import (
    _import_qilin_xhs_with_quality,
    _qilin_frame_to_events,
    import_dataset,
)


def _quality() -> dict:
    """创建与 Qilin 适配器契约一致的可变质量报告初始结构。

    Returns:
        dict: 全部计数归零、时间戳为 None 的空白质量报告。

    Note:
        每个用例独立调用以获得全新实例：若复用同一个 dict，上一用例
        累加的计数会污染下一用例的断言。字段名必须与适配器实际写入
        的键一致，适配器改键名会在这里以 KeyError/断言失败的形式暴露。
    """
    return {
        "files": 0,
        "requests": 0,
        "requests_without_results": 0,
        "invalid_requests": 0,
        "invalid_details": 0,
        "duplicate_exposures_merged": 0,
        "exposures": 0,
        "positive_exposures": 0,
        "negative_exposures": 0,
        "dwell_only_exposures": 0,
        "exposures_with_page_time": 0,
        "rows": 0,
        "event_labels": 0,
        "representative_event_counts": {},
        "event_label_counts": {},
        "timestamp_min": None,
        "timestamp_max": None,
        "splits": {},
    }


class ArrowLike:
    """提供 ``as_py`` 方法的最小 Arrow 标量替身，用于测试嵌套解包。"""

    def __init__(self, value):
        """保存待返回的 Python 值，模拟 pyarrow Scalar 的包装层。"""
        self.value = value

    def as_py(self):
        """返回底层 tuple/mapping，验证适配器不强依赖 pyarrow 类型。"""
        return self.value


def test_qilin_nested_shapes_preserve_actions_without_duplicate_views():
    """测试点：嵌套推荐/搜索结果应合并同物品重复动作并保留排序与多热标签。

    预置：note 10 同请求 click+like 两条、note 11 三正、note 12 纯 dwell、
    note 13 零停留，以及经 ArrowLike 包装的搜索结果；步骤：转换后按行断言
    事件序列与标签；预期：输出 [click,collect,dwell,view,click]、时间/位置
    保序、note10 合并为 ctr=1&like=1（duplicate_exposures_merged=1）、
    note12 dwell 标签为 1，质量计数 exposures/rows/event_labels 正确。
    """
    details = np.asarray(
        [
            {
                "note_idx": 10,
                "click": 1,
                "request_timestamp": 100,
                "page_time": 2,
                "position": 3,
            },
            {
                "note_idx": 10,
                "like": 1,
                "request_timestamp": 100,
                "page_time": 5,
                "position": 3,
            },
            {
                "note_idx": 11,
                "collect": 1,
                "comment": 1,
                "share": 1,
                "request_timestamp": 101,
                "page_time": 7,
                "position": 4,
            },
            {"note_idx": 12, "request_timestamp": 102, "page_time": 20, "position": 5},
            {"note_idx": 13, "request_timestamp": 103, "page_time": 0, "position": 6},
        ],
        dtype=object,
    )
    frame = pd.DataFrame(
        [
            {"user_idx": 7, "rec_result_details_with_idx": details},
            {
                "user_idx": 8,
                "search_result_details_with_idx": ArrowLike(
                    (
                        ArrowLike(
                            {
                                "note_idx": 20,
                                "click": True,
                                "search_timestamp": 200,
                                "page_time": 3,
                                "position": 2,
                            }
                        ),
                    )
                ),
            },
        ]
    )
    quality = _quality()
    rows = _qilin_frame_to_events(frame, "recommendation_train", quality)
    actual = pd.DataFrame.from_records(
        rows,
        columns=INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS,
    )

    assert list(actual["event_type"]) == ["click", "collect", "dwell", "view", "click"]
    assert list(actual["user_id"]) == ["7"] * 4 + ["8"]
    assert list(actual["note_id"]) == ["10", "11", "12", "13", "20"]
    assert list(actual["timestamp"]) == [100, 101, 102, 103, 200]
    assert list(actual["position"]) == [3, 4, 5, 6, 2]
    assert list(
        actual.loc[actual["note_id"] == "10", ["label_ctr", "label_like"]].iloc[0]
    ) == [1, 1]
    assert list(
        actual.loc[
            actual["note_id"] == "11", ["label_collect", "label_comment", "label_share"]
        ].iloc[0]
    ) == [1, 1, 1]
    assert actual.loc[actual["note_id"] == "12", "label_dwell"].iloc[0] == 1
    assert quality["duplicate_exposures_merged"] == 1
    assert quality["exposures"] == 5
    assert quality["rows"] == 5
    assert quality["event_labels"] == 7


def test_qilin_conversion_is_deterministic():
    """测试点：同一 DataFrame 连续转换两次应得到逐行完全一致的结果。

    预置：单用户两条同时间戳不同位置的嵌套结果；步骤：独立转换两次后做
    check_exact 的帧比较；预期：完全相等。防止迭代序或哈希随机化进入输出。
    """
    frame = pd.DataFrame(
        [
            {
                "user_idx": 3,
                "rec_result_details_with_idx": [
                    {
                        "note_idx": 30,
                        "like": 1,
                        "request_timestamp": 300,
                        "position": 2,
                    },
                    {
                        "note_idx": 31,
                        "click": 0,
                        "request_timestamp": 300,
                        "position": 1,
                    },
                ],
            }
        ]
    )
    first = pd.DataFrame.from_records(
        _qilin_frame_to_events(frame, "recommendation_train", _quality()),
        columns=INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS,
    )
    second = pd.DataFrame.from_records(
        _qilin_frame_to_events(frame, "recommendation_train", _quality()),
        columns=INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS,
    )
    pd.testing.assert_frame_equal(first, second, check_exact=True)


QILIN_REAL_ROOT = (
    Path(
        os.getenv(
            "DATASETS_DIR", str(Path(__file__).resolve().parents[3] / "datasets")
        )
    )
    / "Qilin"
    / "raw"
)


@pytest.mark.skipif(
    not (QILIN_REAL_ROOT / "recommendation_train").exists(),
    reason="real Qilin parquet is not provisioned",
)
def test_real_qilin_parquet_sample_is_non_empty_and_deterministic():
    """测试点：真实 Qilin parquet（本机可选）导入应非空、标签合法且哈希稳定。

    预置：固定路径下已准备的真实数据，限 256 请求；步骤：独立导入两次并
    比较帧与 canonical_sha256；预期：行数>0、事件类型在七类白名单内、ID 非空、
    时间戳为正、行数等于 exposures、六标签列齐全、两次结果逐行与哈希一致。
    缺少本地数据时跳过而非失败。
    """
    first, first_quality = _import_qilin_xhs_with_quality(
        QILIN_REAL_ROOT,
        {},
        max_requests_per_split=256,
        include_splits=("recommendation_train", "recommendation_test"),
    )
    second, second_quality = _import_qilin_xhs_with_quality(
        QILIN_REAL_ROOT,
        {},
        max_requests_per_split=256,
        include_splits=("recommendation_train", "recommendation_test"),
    )
    assert len(first) > 0
    assert set(first["event_type"]) <= {
        "view",
        "dwell",
        "click",
        "like",
        "collect",
        "comment",
        "share",
    }
    assert first["user_id"].str.len().gt(0).all()
    assert first["note_id"].str.len().gt(0).all()
    assert first["timestamp"].gt(0).all()
    assert len(first) == first_quality["exposures"]
    assert set(OPTIONAL_INTERACTION_LABEL_COLUMNS) <= set(first.columns)
    assert first_quality["files"] == 2
    assert first_quality["canonical_sha256"] == second_quality["canonical_sha256"]
    pd.testing.assert_frame_equal(first, second, check_exact=True)


def test_optional_impression_labels_survive_canonical_validation():
    """测试点：规范校验应保留六个可选 label 列并传递给旧特征/标签构造器。

    预置：带完整六标签的 click 行；步骤：validate_interactions 后检查列序，
    再经 build_feature_frame 提取标签；预期：列序为规范列+可选标签列、三个
    正标签保留、构造器输出与显式标签一致。防止校验环节静默丢弃监督信号。
    """
    row = {
        "user_id": "u",
        "note_id": "n",
        "event_type": "click",
        "timestamp": 1,
        "position": 1,
        "dwell_time": 20,
        "category_id": "",
        "author_id": "",
        "device_id": "",
        "label_ctr": 1,
        "label_like": 1,
        "label_collect": 0,
        "label_dwell": 1,
        "label_comment": 0,
        "label_share": 0,
    }
    actual = validate_interactions(pd.DataFrame([row]))
    assert (
        list(actual.columns) == INTERACTION_COLUMNS + OPTIONAL_INTERACTION_LABEL_COLUMNS
    )
    assert actual.loc[0, "label_ctr"] == 1
    assert actual.loc[0, "label_like"] == 1
    assert actual.loc[0, "label_dwell"] == 1
    _, labels, _ = build_feature_frame(actual)
    assert labels.loc[0].to_dict() == {
        "ctr": 1.0,
        "like": 1.0,
        "collect": 0.0,
        "dwell": 1.0,
        "comment": 0.0,
        "share": 0.0,
    }


def test_legacy_feature_frame_does_not_build_and_discard_coarse_features(monkeypatch):
    """测试点：旧兼容入口只构造 6 个基础特征，不得物化未使用的 coarse 50D。

    预置：monkeypatch 把 build_coarse_feature_frame 替换为触发即失败的哨兵；
    步骤：调用 build_feature_frame；预期：特征/标签 shape 均为 (1,6) 且哨兵
    未被触发。防止兼容路径付出隐藏的无效计算。
    """
    row = {
        "user_id": "u",
        "note_id": "n",
        "event_type": "view",
        "timestamp": 1,
        "position": 1,
        "dwell_time": 0,
        "category_id": "",
        "author_id": "",
        "device_id": "",
    }

    def unexpected_call(_):
        """若测试路径错误触发 coarse builder，立即报告隐藏的无效计算。"""
        raise AssertionError(
            "build_feature_frame must not materialize unused 50-D coarse features"
        )

    monkeypatch.setattr(baseline_data, "build_coarse_feature_frame", unexpected_call)
    features, labels, _ = build_feature_frame(pd.DataFrame([row]))
    assert features.shape == (1, 6)
    assert labels.shape == (1, 6)


def test_qilin_default_import_excludes_test_split(tmp_path):
    """测试点：未显式指定 split 时应只导入训练目录，隔离评测样本。

    预置：train/test 两个目录各含一条不同用户的 parquet；步骤：不带
    include_splits 调用导入；预期：输出仅含训练用户、quality.splits 只记录
    recommendation_train。防止评测数据泄漏进训练输出。
    """
    train = tmp_path / "recommendation_train"
    test = tmp_path / "recommendation_test"
    train.mkdir()
    test.mkdir()
    pd.DataFrame(
        [
            {
                "user_idx": 1,
                "rec_result_details_with_idx": [
                    {
                        "note_idx": 10,
                        "click": 1,
                        "request_timestamp": 100,
                        "position": 1,
                    }
                ],
            }
        ]
    ).to_parquet(train / "part.parquet", index=False)
    pd.DataFrame(
        [
            {
                "user_idx": 2,
                "rec_result_details_with_idx": [
                    {
                        "note_idx": 20,
                        "click": 1,
                        "request_timestamp": 200,
                        "position": 1,
                    }
                ],
            }
        ]
    ).to_parquet(test / "part.parquet", index=False)

    actual, quality = _import_qilin_xhs_with_quality(tmp_path, {})
    assert list(actual["user_id"]) == ["1"]
    assert set(quality["splits"]) == {"recommendation_train"}


def test_import_dataset_writes_qilin_quality_report(tmp_path):
    """测试点：端到端 manifest 导入应写出交互、质量报告与 artifact 三件套。

    预置：合法 manifest 指向含 click+like+page_time 的训练 parquet；步骤：
    import_dataset 后解析质量报告与 artifact；预期：rows=1、event_labels=3、
    stats.columns 含可选标签列、artifact 记录 quality_report 与 interactions
    输出路径及列契约。
    """
    dataset_root = tmp_path / "raw"
    train = dataset_root / "recommendation_train"
    train.mkdir(parents=True)
    pd.DataFrame(
        [
            {
                "user_idx": 1,
                "rec_result_details_with_idx": [
                    {
                        "note_idx": 10,
                        "click": 1,
                        "like": 1,
                        "request_timestamp": 100,
                        "page_time": 20,
                        "position": 1,
                    }
                ],
            }
        ]
    ).to_parquet(train / "part.parquet", index=False)
    manifest = {
        "manifest_schema_version": "1.0",
        "dataset_root": str(dataset_root),
        "dataset": {
            "dataset_id": "qilin",
            "variant": "xhs-search-rec",
            "include_splits": ["recommendation_train"],
        },
        "download": {"performed_by_adapter": False},
        "license": {"name": "test fixture", "license_acknowledged": True},
        "limits": {"max_uncompressed_size_bytes": 1000000},
        "files": [
            {
                "path": "recommendation_train/part.parquet",
                "role": "train_interactions",
                "format": "parquet",
            }
        ],
    }
    manifest_path = tmp_path / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    result = import_dataset(manifest_path, tmp_path / "out")
    quality = json.loads(result.quality_report_path.read_text(encoding="utf-8"))
    artifact = json.loads(result.artifact_path.read_text(encoding="utf-8"))
    assert quality["adapter_quality"]["rows"] == 1
    assert quality["adapter_quality"]["event_labels"] == 3
    assert (
        quality["stats"]["columns"]
        == INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS
    )
    assert artifact["outputs"]["quality_report"]["path"] == "dataset_quality.json"
    assert (
        artifact["outputs"]["interactions"]["columns"]
        == INTERACTION_COLUMNS
        + [OPTIONAL_REQUEST_COLUMN]
        + OPTIONAL_INTERACTION_LABEL_COLUMNS
    )
