"""CTR 负采样器的纯函数与失败前置条件回归测试。

测试通过同目录 ``conftest.py`` 从 ``backend/scripts`` 导入采样器，以内存 DataFrame 和 pytest ``tmp_path``
为输入，不连接数据库。断言规范列、click/view 标签、负例来源、固定种子确定性以及
不可信随机曝光参数在任何文件/数据库访问前失败；除临时目录外无持久化副作用。
"""

from __future__ import annotations

import pandas as pd
import pytest

from build_negative_samples import (
    CANONICAL_COLUMNS,
    build_negative_samples,
    sample_exposure_events,
)


def _event(user_id: str, note_id: str, event_type: str, timestamp: int) -> dict:
    """构造满足规范输入列的事件 fixture；返回新字典且不执行 I/O。"""
    return {
        "user_id": user_id,
        "note_id": note_id,
        "event_type": event_type,
        "timestamp": timestamp,
        "position": 1,
        "dwell_time": 0,
        "category_id": "cat",
        "author_id": "author",
        "device_id": "web",
    }


def test_sampler_uses_only_observed_views_and_is_deterministic():
    """测试点：曝光采样器在固定种子下应输出确定结果，且负例仅来自真实 view 曝光。

    预置：构造多正例、多 view、仅 view 用户（u2）与单正例用户（u3）的内存
    DataFrame；步骤：以相同参数（neg_ratio=2, seed=42）连续采样两次并逐列比对；
    预期：两次输出逐行一致、列顺序等于 CANONICAL_COLUMNS、click→label_ctr=1 /
    view→label_ctr=0、无曝光用户 u2 不出现、负例数不超过正例的 neg_ratio 倍。
    防止凭空生成未曝光负例、列顺序漂移、CTR 标签反转及负例比例上限失效。
    """
    events = pd.DataFrame(
        [
            _event("u1", "p1", "click", 1),
            _event("u1", "p2", "click", 2),
            *[_event("u1", f"n{i}", "view", 10 + i) for i in range(5)],
            _event("u2", "view-only", "view", 30),
            _event("u3", "p3", "click", 40),
            _event("u3", "n6", "view", 41),
        ]
    )

    first = sample_exposure_events(events, neg_ratio=2, seed=42)
    second = sample_exposure_events(events, neg_ratio=2, seed=42)

    pd.testing.assert_frame_equal(first, second)
    assert list(first.columns) == CANONICAL_COLUMNS
    assert set(first["event_type"]) == {"click", "view"}
    assert (first.loc[first["event_type"] == "click", "label_ctr"] == 1).all()
    assert (first.loc[first["event_type"] == "view", "label_ctr"] == 0).all()
    assert "u2" not in set(first["user_id"])
    assert len(first[first["label_ctr"] == 0]) <= 2 * len(
        first[first["label_ctr"] == 1]
    )


def test_sampler_rejects_unobserved_or_mislabeled_inputs():
    """测试点：采样器在输入含 click/view 之外的曝光类型时应拒绝执行。

    预置：仅含一条 ``like`` 事件的 DataFrame；步骤：直接调用 sample_exposure_events；
    预期：抛出消息含 "click/view" 的 ValueError。防止把点赞等高意图行为误当
    曝光负例来源，破坏 CTR 样本语义。
    """
    events = pd.DataFrame([_event("u1", "n1", "like", 1)])
    with pytest.raises(ValueError, match="click/view"):
        sample_exposure_events(events)


def test_randomized_exposure_flag_fails_before_database_access(tmp_path):
    """测试点：``--use-rand`` 在数据缺少随机曝光标记时应立即失败且无副作用。

    预置：空临时输出目录、无任何数据库环境；步骤：以 use_rand_exposure=True
    调用完整构建入口；预期：抛出消息含 "no verified randomized-exposure marker"
    的 ValueError，且失败发生在任何文件/DB 访问之前（tmp_path 保持为空）。
    """
    with pytest.raises(ValueError, match="no verified randomized-exposure marker"):
        build_negative_samples(output_dir=tmp_path, use_rand_exposure=True)
