"""export_training_events 的归因与产物契约测试。

只测纯函数（归因选择、事件全序、manifest 计数、时间边界解析），不连接数据库：
真实读写由 CI 的 recall-two-tower 全栈步骤覆盖。这些用例锁住三条容易静默退化的语义：

1. 只归因「不晚于互动」的曝光——未来曝光若被算作前置曝光，样本就带上了时间泄露；
2. 归因窗口边界含等号、超窗即丢——窗口语义漂移会同时改变正样本量与分布；
3. 输出按全序排序且逐字节确定——否则同一份数据每次导出的指纹都不一样，无法对账。
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

import pytest

from export_training_events import (
    attribute_interactions,
    build_manifest,
    build_training_events,
    parse_bound,
    write_jsonl,
)


def exposure(
    row_id: int,
    user_id: int,
    note_id: int,
    exposed_ms: int,
    position: int = 0,
) -> dict:
    """构造一条 CLIENT 曝光行，字段与 load_client_exposures 的输出一致。"""
    return {
        "row_id": row_id,
        "user_id": user_id,
        "note_id": note_id,
        "event_id": f"s-1:{note_id}",
        "session_id": "s-1",
        "position": position,
        "experiment": "",
        "bucket": "control",
        "policy_version": "two-tower-v1@1|coarse-v1+fine-v2",
        "exposed_ms": exposed_ms,
    }


def interaction(
    row_id: int,
    user_id: int,
    note_id: int,
    event_type: str,
    timestamp_ms: int,
    dwell_time: int | None = None,
) -> dict:
    """构造一条互动行，字段与 load_interactions 的输出一致。"""
    return {
        "row_id": row_id,
        "user_id": user_id,
        "note_id": note_id,
        "event_type": event_type,
        "position": None,
        "dwell_time": dwell_time,
        "timestamp_ms": timestamp_ms,
    }


def test_attributes_to_latest_preceding_exposure() -> None:
    """测试点：同一 (user,note) 有多条曝光时，互动必须归因到最近的一条。

    预置：t=1000 与 t=5000 两条曝光、t=6000 一次点赞；步骤：window=10s 归因；
    预期：归因到 t=5000 的曝光，lag=1000ms。归因到更早的曝光会低估真实曝光位置。
    """
    exposures = [exposure(1, 7, 10, 1_000), exposure(2, 7, 10, 5_000)]
    attributed, stats = attribute_interactions(
        [interaction(1, 7, 10, "like", 6_000)], exposures, 10_000
    )

    assert stats["attributed"] == 1
    assert attributed[0]["exposure_event_id"] == "s-1:10"
    assert attributed[0]["lag_ms"] == 1_000


def test_exposure_after_interaction_does_not_attribute() -> None:
    """测试点：晚于互动的曝光不能作为归因来源（否则构成时间泄露）。

    预置：曝光 t=5000，互动 t=4000；步骤：归因；
    预期：attributed=0、dropped=1。
    """
    _, stats = attribute_interactions(
        [interaction(1, 7, 10, "collect", 4_000)],
        [exposure(1, 7, 10, 5_000)],
        10_000,
    )

    assert stats["attributed"] == 0
    assert stats["dropped"] == 1
    assert stats["dropped_by_type"] == {"collect": 1}


def test_window_boundary_is_inclusive_then_excluded() -> None:
    """测试点：归因窗口含等号，超过 1ms 即丢弃。

    预置：曝光 t=0、窗口 1000ms；步骤：分别归因 t=1000 与 t=1001 的互动；
    预期：前者成功、后者被丢。边界语义漂移会同时改变正样本量与分布。
    """
    attributed, stats = attribute_interactions(
        [interaction(1, 7, 10, "share", 1_000)],
        [exposure(1, 7, 10, 0)],
        1_000,
    )
    assert stats["attributed"] == 1
    assert attributed[0]["lag_ms"] == 1_000

    _, over = attribute_interactions(
        [interaction(2, 7, 10, "share", 1_001)],
        [exposure(1, 7, 10, 0)],
        1_000,
    )
    assert over["attributed"] == 0
    assert over["dropped_by_type"] == {"share": 1}


def test_unattributed_interactions_are_dropped_by_type() -> None:
    """测试点：没有曝光前置的互动按类型丢弃并计数，不混进训练事件。

    预置：两个用户对未曝光笔记点赞/评论；步骤：归因；
    预期：attributed=0，dropped_by_type 精确为 {like:1, comment:1}。
    """
    _, stats = attribute_interactions(
        [
            interaction(1, 7, 99, "like", 2_000),
            interaction(2, 8, 98, "comment", 3_000),
        ],
        [exposure(1, 7, 10, 1_000)],
        10_000,
    )

    assert stats["total"] == 2
    assert stats["attributed"] == 0
    assert stats["dropped_by_type"] == {"comment": 1, "like": 1}


def test_every_exposure_becomes_a_view_event() -> None:
    """测试点：每次真实曝光都产生一条 view 事件，即使没有任何互动。

    预置：两条曝光 + 一条归因成功的点赞；步骤：构造事件；
    预期：共 3 条，按时间升序，view 的 meta.source=exposure，互动的 meta 带归因信息。
    """
    exposures = [exposure(1, 7, 10, 1_000, position=0), exposure(2, 7, 11, 2_000, position=1)]
    attributed, _ = attribute_interactions(
        [interaction(1, 7, 11, "like", 3_000)], exposures, 10_000
    )

    events = build_training_events(exposures, attributed)

    assert [event["event_type"] for event in events] == ["view", "view", "like"]
    assert [event["timestamp_ms"] for event in events] == [1_000, 2_000, 3_000]
    assert events[0]["meta"]["source"] == "exposure"
    assert events[0]["meta"]["position"] == 0
    # 策略号必须进入 view 事件：离线按策略分组做 A/B/反事实评估的唯一依据。
    assert (
        events[0]["meta"]["policy_version"]
        == "two-tower-v1@1|coarse-v1+fine-v2"
    )
    assert events[2]["meta"]["source"] == "interaction"
    assert events[2]["meta"]["attribution"]["event_id"] == "s-1:11"


def test_events_are_byte_deterministic_regardless_of_input_order(tmp_path) -> None:
    """测试点：同一批数据无论输入顺序如何，写出的 JSONL 逐字节一致。

    预置：两条曝光 + 一条互动，先用正序再用逆序传参；步骤：各写一次并取 sha256；
    预期：两次哈希相同。否则同一份数据每次导出指纹不同，无法与训练 run 对账。
    """
    exposures = [exposure(1, 7, 10, 1_000), exposure(2, 7, 11, 2_000)]
    attributed, _ = attribute_interactions(
        [interaction(1, 7, 10, "like", 3_000)], exposures, 10_000
    )

    first = write_jsonl(
        build_training_events(exposures, attributed), tmp_path / "a.jsonl"
    )
    reversed_events = build_training_events(
        list(reversed(exposures)), attributed
    )
    second = write_jsonl(reversed_events, tmp_path / "b.jsonl")

    assert first == second
    assert (tmp_path / "a.jsonl").read_bytes() == (tmp_path / "b.jsonl").read_bytes()


def test_manifest_counts_match_events() -> None:
    """测试点：manifest 的曝光/互动/事件计数必须自洽，且不含时钟字段。

    预置：2 条曝光、2 条互动（1 条成功归因）；步骤：构造 manifest；
    预期：events = 曝光 + 归因成功；attribution_rate = 成功/总数；无 generated_at 键。
    """
    manifest = build_manifest(
        attribution_window_seconds=86_400,
        exposure_count=2,
        exposures_by_policy={"two-tower-v1@1|coarse-v1+fine-v2": 2},
        interaction_stats={
            "total": 2,
            "attributed": 1,
            "dropped": 1,
            "attributed_by_type": {"like": 1},
            "dropped_by_type": {"share": 1},
        },
        events_count=3,
        notes_count=5,
        events_sha256="a" * 64,
        notes_sha256="b" * 64,
    )

    assert manifest["schema"] == "training-events-v1"
    assert manifest["events"] == manifest["exposures"] + manifest["interactions"]["attributed"]
    assert manifest["interactions"]["attribution_rate"] == 0.5
    # 策略分布必须落进清单且能按 key 求和到曝光总数，供离线按策略对账。
    assert manifest["exposures_by_policy"] == {
        "two-tower-v1@1|coarse-v1+fine-v2": 2
    }
    assert sum(manifest["exposures_by_policy"].values()) == manifest["exposures"]
    assert "generated_at" not in manifest
    # ensure_ascii=False 下的序列化必须可往返，供下游直接解析。
    assert json.loads(json.dumps(manifest, ensure_ascii=False)) == manifest


def test_parse_bound_interprets_naive_time_as_utc() -> None:
    """测试点：无时区的时间按 UTC 解释，显式时区换算到 UTC，非法文本抛错。

    预置：三种输入；步骤：parse_bound；
    预期：naive 补 UTC、带偏移换算、None 保持 None、非法值抛 ValueError。
    """
    assert parse_bound(None) is None
    assert parse_bound("") is None
    assert parse_bound("2026-12-01") == datetime(2026, 12, 1, tzinfo=timezone.utc)
    assert parse_bound("2026-12-01T08:00:00+08:00") == datetime(
        2026, 12, 1, 0, 0, tzinfo=timezone.utc
    )
    with pytest.raises(ValueError):
        parse_bound("2026/12/01")


def test_negative_window_is_rejected() -> None:
    """测试点：负归因窗口必须报错，不能被当成「永不过期」。

    预置：window=-1；步骤：归因；
    预期：抛 ValueError。负窗口静默通过会让所有互动都被丢弃，且没有任何告警。
    """
    with pytest.raises(ValueError):
        attribute_interactions(
            [interaction(1, 7, 10, "like", 1_000)], [exposure(1, 7, 10, 0)], -1
        )
