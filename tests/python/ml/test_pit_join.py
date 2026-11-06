"""PIT join 管线单元测试：无未来泄露、状态正确性、维度契约、确定性、导出脚本 mock。

测试不访问数据库/网络；导出脚本用 mock 的 ``get_pg_conn`` 验证，不依赖真实 PostgreSQL。
"""

from __future__ import annotations

import json
import math
import sys
from contextlib import contextmanager
from pathlib import Path

import numpy as np
import pytest

from scripts.baseline_data import (
    COARSE_DIM,
    EVENT_LABELS,
    LOG1P_1000,
    LOG1P_20,
    LOG1P_50,
    stable_hash,
)
from scripts.pit_join import (
    DWELL_POSITIVE_SECONDS_PIT,
    PitStateMachine,
    RECENT_ACTIONS_LIMIT,
    TAG_DECAY_FACTOR,
    TAG_REMOVE_THRESHOLD,
    build_pit_samples,
    main as pit_main,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / "backend" / "scripts"))


# --- 工具 ---


def write_jsonl(path: Path, rows: list[dict]) -> Path:
    """把字典列表写成 UTF-8 JSONL 文件。

    Args:
        path: 目标文件路径。
        rows: 可 JSON 序列化的字典列表，每行一条。

    Returns:
        Path: 原样返回目标路径，便于链式断言。

    Note:
        仅写临时文件，无其他副作用；中文不做 ASCII 转义以贴近生产数据形态。
    """
    path.write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
        encoding="utf-8",
    )
    return path


def event(user_id, note_id, event_type, timestamp_ms, meta=None) -> dict:
    """构造符合 pit_join 输入契约的最小事件 fixture。

    Args:
        user_id: 用户标识（字符串化后参与哈希）。
        note_id: 笔记标识，必须存在于 notes 映射。
        event_type: 事件类型，须在管线支持的白名单内。
        timestamp_ms: 毫秒时间戳，决定回放顺序与可见性。
        meta: 附加元数据（如 dwell_time），缺省为空字典。

    Returns:
        dict: 新构造的事件字典，不共享可变默认值。
    """
    return {
        "user_id": user_id,
        "note_id": note_id,
        "event_type": event_type,
        "timestamp_ms": timestamp_ms,
        "meta": meta or {},
    }


def note(note_id, created_at_ms=1_000_000, category_id="catA", tags=None) -> dict:
    """构造符合 pit_join 输入契约的已过审笔记 fixture。

    Args:
        note_id: 笔记标识。
        created_at_ms: 创建毫秒时间戳，默认远早于测试事件时间。
        category_id: 类目 ID，影响 recent_cat_sim 特征。
        tags: 标签列表，影响 tag_match 特征，缺省为空。

    Returns:
        dict: 新构造的笔记字典，status 固定 APPROVED。
    """
    return {
        "note_id": note_id,
        "created_at_ms": created_at_ms,
        "category_id": category_id,
        "tags": tags or [],
        "status": "APPROVED",
    }


def f32(value: float) -> float:
    """期望值按管线相同路径做 float32 舍入，用于逐位比较。"""
    return float(np.float32(value))


def notes_map(rows: list[dict]) -> dict[str, dict]:
    """把笔记列表转成管线期望的 ``note_id -> note`` 字符串键映射。

    Args:
        rows: :func:`note` 构造的笔记字典列表。

    Returns:
        dict: 键为字符串化 note_id 的映射，与 JSONL 读入形态一致。
    """
    return {str(row["note_id"]): row for row in rows}


# --- 无未来泄露 ---


class TestNoFutureLeak:
    def test_event_visible_only_to_strictly_later_samples(self):
        """测试点：事件只对严格晚于自身的样本可见（before-t 语义）。

        预置：t1 like + t2/t3 view 共三条事件；步骤：构建 PIT 样本并检查
        log_like_count/log_exposure_count 维度与标签；预期：t1 样本不含自身
        like（索引 5 为 0）、t2/t3 可见、t2 曝光计数 1 条而 t3 累计 2 条，
        标签由事件自身定义（like→like=1，view→全 0）。
        """
        notes = notes_map([note(1)])
        events = [
            event("u1", 1, "like", 1000),
            event("u1", 1, "view", 2000),
            event("u1", 1, "view", 3000),
        ]
        samples = build_pit_samples(events, notes)

        assert len(samples) == 3
        s1, s2, s3 = samples

        # log_like_count 索引 5；t1 样本（like 自身）不得包含 t1
        assert s1["features"][5] == 0.0
        # t2/t3 样本可见 t1 的 like
        assert s2["features"][5] == f32(math.log1p(1) / LOG1P_50)
        assert s3["features"][5] == f32(math.log1p(1) / LOG1P_50)

        # log_exposure_count 索引 3：t2 只见 t1 一条，t3 见 t1+t2 两条
        assert s2["features"][3] == f32(math.log1p(1) / LOG1P_1000)
        assert s3["features"][3] == f32(math.log1p(2) / LOG1P_1000)

        # 标签由事件自身定义：like 事件是正样本，view 是观测负样本
        assert s1["labels"] == {
            "ctr": 0,
            "like": 1,
            "collect": 0,
            "dwell": 0,
            "comment": 0,
            "share": 0,
        }
        assert s2["labels"] == {
            "ctr": 0,
            "like": 0,
            "collect": 0,
            "dwell": 0,
            "comment": 0,
            "share": 0,
        }
        assert s3["labels"] == {
            "ctr": 0,
            "like": 0,
            "collect": 0,
            "dwell": 0,
            "comment": 0,
            "share": 0,
        }

    def test_same_timestamp_events_are_not_mutually_visible(self):
        """测试点：同毫秒事件按输入顺序逐个应用且互相不可见。

        预置：like 与 view 同毫秒（1000）再加一条 t=2000 的 view；步骤：构建
        样本并检查同毫秒 view 的 like 计数；预期：该样本索引 5 为 0，t3 样本
        可见同毫秒两条。锁定"同刻不泄漏"的边界语义。
        """
        notes = notes_map([note(1)])
        events = [
            event("u1", 1, "like", 1000),
            event("u1", 1, "view", 1000),  # 与 like 同毫秒
            event("u1", 1, "view", 2000),
        ]
        samples = build_pit_samples(events, notes)

        # 同毫秒的 view 样本不得看到 like（like 尚未应用）
        assert samples[1]["features"][5] == 0.0
        # 但 t3 样本看到同毫秒的两条（输入顺序保证 like 先应用）
        assert samples[2]["features"][5] == f32(math.log1p(1) / LOG1P_50)
        assert samples[2]["features"][3] == f32(math.log1p(2) / LOG1P_1000)

    def test_event_ordering_is_deterministic_by_timestamp(self):
        """测试点：乱序输入应按时间升序回放，输出与有序输入完全一致。

        预置：同一组事件分别以乱序与有序两种顺序输入；步骤：各自构建样本后
        整体比较；预期：样本列表相等且时间戳严格升序 [1000,2000,3000]。
        """
        notes = notes_map([note(1)])
        unordered = [
            event("u1", 1, "view", 3000),
            event("u1", 1, "like", 1000),
            event("u1", 1, "view", 2000),
        ]
        ordered = [
            event("u1", 1, "like", 1000),
            event("u1", 1, "view", 2000),
            event("u1", 1, "view", 3000),
        ]
        s_unordered = build_pit_samples(unordered, notes)
        s_ordered = build_pit_samples(ordered, notes)
        assert s_unordered == s_ordered
        assert [s["timestamp_ms"] for s in s_unordered] == [1000, 2000, 3000]


# --- 状态正确性（人工手算） ---


class TestStateCorrectness:
    def test_manual_counts_match_hand_computed_features(self):
        """测试点：5 条已知事件后的 before-t 特征应与手算值逐维一致。

        预置：6 条事件（末条为采样点，before-t 状态=前 5 条）与带类目/标签的
        笔记；步骤：取末样本特征按契约索引逐一断言；预期：exposure=5/like=2/
        collect=1/comment=0 的 log 归一值、用户活跃桶、16 维 cross_hash 与
        stable_hash 手算一致、recent_cat_sim=1.0、tag 兴趣分 clamp 到 1.0；
        首条样本计数全 0 且使用默认相似度/匹配常量。
        """
        notes = notes_map([note(1, category_id="catA", tags=["tech", "ai"])])
        events = [
            event("u1", 1, "view", 1000),
            event("u1", 1, "like", 2000),
            event("u1", 1, "collect", 3000),
            event("u1", 1, "view", 4000),
            event("u1", 1, "like", 5000),
            event("u1", 1, "view", 6000),  # 第 6 条：before-t 状态=前 5 条
        ]
        samples = build_pit_samples(events, notes)
        last = samples[-1]
        feats = last["features"]

        # 索引 3-7：exposure=5, click=0, like=2, collect=1, comment=0
        assert feats[3] == f32(math.log1p(5) / LOG1P_1000)
        assert feats[4] == 0.0
        assert feats[5] == f32(math.log1p(2) / LOG1P_50)
        assert feats[6] == f32(math.log1p(1) / LOG1P_20)
        assert feats[7] == 0.0

        # 索引 2：user_activity_bucket = min(log1p(5)/log1p(1000), 1)
        assert feats[2] == f32(min(math.log1p(5) / LOG1P_1000, 1.0))

        # 索引 34-49：cross_hash 存在且稳定（确定性哈希规则逐维手算）
        for i in range(16):
            assert feats[34 + i] == f32(stable_hash("u1", "1", "catA", i, mod=10000))

        # 索引 24：recent_cat_sim_0 —— 5 条全在 catA，占比 1.0
        assert feats[24] == 1.0
        # 索引 29：tag_match_0 —— tech 兴趣分 = 1+0.99+0.99^2+0.99^3+0.99^4 ≈ 4.90，
        # 被契约 clamp 到 1.0（同频 tag 逐条 +1.0）
        assert feats[29] == 1.0

        # 首条样本：无任何先前事件 → 计数 0、默认相似度/匹配
        first = samples[0]["features"]
        assert first[3] == 0.0 and first[5] == 0.0
        assert first[24] == 0.5  # DEFAULT_RECENT_CAT_SIM
        assert first[29] == 0.0  # DEFAULT_TAG_MATCH

    def test_state_machine_dwell_and_recent_actions_semantics(self):
        """测试点：状态机的 dwell 累积与 recent_actions 环形窗口语义应正确。

        预置：55 条交替 view（命中两个笔记）+ 1 条 dwell=4.5s；步骤：逐条
        apply 后检查计数与队列；预期：dwell_count=1、总秒数 4.5、note1 曝光
        29 次、recent_actions 长度等于 RECENT_ACTIONS_LIMIT 且队首为最新 note；
        另验证 dwell 事件自身不入 before-t 特征。
        """
        machine = PitStateMachine(
            notes_map([note(1, category_id="catA"), note(2, category_id="catB")])
        )
        for i in range(55):
            machine.apply(event("u1", 1 if i % 2 == 0 else 2, "view", 1000 + i))
        machine.apply(event("u1", 1, "dwell", 2000, meta={"dwell_time": 4.5}))

        assert machine.note_stats["1"]["dwell_count"] == 1
        assert machine.note_stats["1"]["total_dwell_seconds"] == 4.5
        assert (
            machine.note_stats["1"]["exposure_count"] == 29
        )  # 55 条中偶数 i 命中 note 1
        assert len(machine.user_stats["u1"]["recent_actions"]) == RECENT_ACTIONS_LIMIT
        # 队首最新：最近一条是 dwell 的 note 1
        assert machine.user_stats["u1"]["recent_actions"][0] == "1"

        # dwell 事件自身不入 before-t 特征（特征在 apply 前构造）
        machine2 = PitStateMachine(notes_map([note(1)]))
        feats_before = machine2.before_t_features(
            event("u1", 1, "dwell", 1000, meta={"dwell_time": 4.5})
        )
        assert feats_before[3] == 0.0

    def test_tag_interest_decay_semantics(self):
        """测试点：tag 兴趣分应按 0.99 衰减、命中 +1.0，低于 0.01 时移除。

        预置：带 tech 标签笔记的连续 view 与后续无标签笔记的长期 view；步骤：
        先断言 3 次命中后的等比和，再循环衰减直到分数跌破阈值；预期：兴趣分
        等于 1+0.99+0.99²，且最终 tech 键从 tag_interests 中消失（对齐
        decayAndUpdateUserTags 语义）。
        """
        machine = PitStateMachine(notes_map([note(1, tags=["tech"])]))
        for i in range(3):
            machine.apply(event("u1", 1, "view", 1000 + i))
        score = 1.0 + TAG_DECAY_FACTOR + TAG_DECAY_FACTOR**2
        assert machine.user_stats["u1"]["tag_interests"]["tech"] == pytest.approx(score)

        # 用无 tag 的 note 反复衰减：3 次 0.99 衰减后 4.90*0.99^3≈4.76 仍在；继续衰减到移除
        machine2 = PitStateMachine(
            notes_map([note(1, tags=["tech"]), note(2, tags=[])])
        )
        for i in range(10):
            machine2.apply(event("u1", 1, "view", 1000 + i))
        baseline = 1.0 * (1 - TAG_DECAY_FACTOR**10) / (1 - TAG_DECAY_FACTOR)
        for i in range(1000):
            machine2.apply(event("u1", 2, "view", 2000 + i))
            if baseline * TAG_DECAY_FACTOR ** (i + 1) < TAG_REMOVE_THRESHOLD:
                assert "tech" not in machine2.user_stats["u1"]["tag_interests"]
                break
        else:
            pytest.fail("长期无兴趣事件后 tag 应被移除")

    def test_dwell_label_threshold(self):
        """测试点：dwell 标签仅在停留时长达到 3s 阈值时为正。

        预置：4.0s 与 2.0s 两条 dwell 事件；步骤：构建样本并检查标签与契约
        常量；预期：前者 dwell=1、后者 dwell=0，且 DWELL_POSITIVE_SECONDS_PIT
        锁定为 3.0。
        """
        notes = notes_map([note(1)])
        events = [
            event("u1", 1, "dwell", 1000, meta={"dwell_time": 4.0}),
            event("u1", 1, "dwell", 2000, meta={"dwell_time": 2.0}),
        ]
        samples = build_pit_samples(events, notes)
        assert samples[0]["labels"]["dwell"] == 1
        assert samples[1]["labels"]["dwell"] == 0
        assert DWELL_POSITIVE_SECONDS_PIT == 3.0


# --- 维度与契约 ---


class TestDimensionAndContract:
    def test_features_are_50_dim_and_labels_have_six_keys(self):
        """测试点：任意事件类型的样本都应满足 50 维特征与六键 0/1 标签契约。

        预置：覆盖全部 7 种事件类型、交替命中两个笔记的 20 条事件；步骤：构建
        样本后逐条检查维度/有限性/float32 可表示性/标签结构；预期：维度恒为
        COARSE_DIM=50、数值全部有限且 float64 视图与 float32 往返逐位相等、
        标签键序与 EVENT_LABELS 一致且取值仅 0/1，meta 含 event_type 与
        state_snapshot_key。
        """
        notes = notes_map(
            [
                note(1, category_id="catA", tags=["tech"]),
                note(2, category_id="catB"),
            ]
        )
        event_types = ["view", "click", "like", "collect", "comment", "share", "dwell"]
        events = [
            event(
                "u1",
                1 if i % 2 == 0 else 2,
                event_types[i % len(event_types)],
                1000 + i,
            )
            for i in range(20)
        ]
        samples = build_pit_samples(events, notes)
        assert len(samples) == 20
        for sample in samples:
            feats = np.asarray(sample["features"], dtype=np.float64)
            assert len(sample["features"]) == COARSE_DIM == 50
            assert np.all(np.isfinite(feats))
            # float32 精确值：float64 视图与 float32 转换逐位相等
            assert np.array_equal(feats, feats.astype(np.float32))
            assert list(sample["labels"]) == list(EVENT_LABELS)
            assert all(value in (0, 1) for value in sample["labels"].values())
            assert sample["meta"]["event_type"] in {
                "view",
                "click",
                "like",
                "collect",
                "comment",
                "share",
                "dwell",
            }
            assert "state_snapshot_key" in sample["meta"]

    def test_click_sample_has_only_ctr_positive(self):
        """测试点：click 事件样本应仅 ctr=1，其余五个标签全为 0。

        预置：一条带 dwell_time=8.0 的 click 事件；步骤：构建样本读取标签；
        预期：多热标签中只有 ctr 为 1（事件只标注自身目标，dwell 不连带置位）。
        """
        notes = notes_map([note(1)])
        samples = build_pit_samples(
            [event("u1", 1, "click", 1000, meta={"dwell_time": 8.0})], notes
        )
        assert samples[0]["labels"] == {
            "ctr": 1,
            "like": 0,
            "collect": 0,
            "dwell": 0,
            "comment": 0,
            "share": 0,
        }

    def test_unknown_note_or_event_type_fails_fast(self):
        """测试点：未知笔记或未知事件类型的脏数据应立即报错拒绝。

        预置：引用不存在 note 999 的事件与事件类型 follow；步骤：分别调用
        build_pit_samples；预期：分别抛出消息含"不在 notes.jsonl"与"不认识的
        事件类型"的 ValueError，不产出静默错误样本。
        """
        with pytest.raises(ValueError, match="不在 notes.jsonl"):
            build_pit_samples([event("u1", 999, "view", 1000)], notes_map([note(1)]))
        with pytest.raises(ValueError, match="不认识的事件类型"):
            build_pit_samples([event("u1", 1, "follow", 1000)], notes_map([note(1)]))


# --- 导出脚本（mock psycopg2 连接层） ---


class TestExportScript:
    def test_export_with_mocked_pg_connection(self, tmp_path, monkeypatch):
        """测试点：导出脚本在 mock PG 连接下应写出规范 events.jsonl。

        预置：两行查询结果（一行全字段、一行大量 NULL）与替换的 get_pg_conn；
        步骤：执行导出并逐行解析输出；预期：计数为 2，首行 meta 五字段完整
        映射，NULL 行 meta 为空对象且时间戳原样保留。
        """
        psycopg2 = pytest.importorskip("psycopg2")  # 无 psycopg2 环境直接跳过
        del psycopg2
        import export_behavior_events as module

        rows = [
            (1, 100, "view", 30, 5.5, 2, "FEED", "android", 1700000000123),
            (2, 200, "like", None, None, None, None, None, 1700000000456),
        ]

        class FakeCursor:
            """返回预置行集的假游标，模拟 export_behavior_events 的只读查询。"""

            def execute(self, sql, params=None):
                """记录 SQL 但不执行；导出脚本只发一条全量查询。

                Args:
                    sql: 查询文本，仅保存不解析。
                    params: 占位参数，忽略。
                """
                self.sql = sql

            def fetchall(self):
                """返回预置的两行行为事件（一行全字段、一行大量 NULL）。

                Returns:
                    list[tuple]: 与 behavior_event 表列序一致的元组列表。
                """
                return rows

        class FakeConn:
            """仅提供 cursor() 的假连接，满足导出脚本的最小依赖面。"""

            def cursor(self):
                """创建新的假游标。

                Returns:
                    FakeCursor: 绑定预置行集的游标实例。
                """
                return FakeCursor()

        @contextmanager
        def fake_get_pg_conn(dsn):
            """替换 get_pg_conn 的上下文管理器，yield 假连接且不做真实连接。

            Args:
                dsn: 连接串参数，被忽略。

            Yields:
                FakeConn: 供 with 块使用的假连接。
            """
            yield FakeConn()

        monkeypatch.setattr(module, "get_pg_conn", fake_get_pg_conn)
        out = tmp_path / "events.jsonl"
        count = module.export_behavior_events(out)
        assert count == 2

        lines = out.read_text(encoding="utf-8").strip().splitlines()
        first = json.loads(lines[0])
        assert first == {
            "user_id": 1,
            "note_id": 100,
            "event_type": "view",
            "timestamp_ms": 1700000000123,
            "meta": {
                "watch_time": 30,
                "dwell_time": 5.5,
                "position": 2,
                "scene": "FEED",
                "device_id": "android",
            },
        }
        second = json.loads(lines[1])
        assert second["meta"] == {}
        assert second["timestamp_ms"] == 1700000000456

    def test_build_dsn_precedence(self, monkeypatch):
        """测试点：连接串解析应遵循 --db-url > user/password > PG_DSN > 默认。

        预置：各来源参数与环境变量按优先级逐一就位；步骤：五种组合依次调用
        build_dsn；预期：每级覆盖低级、空密码不产生冒号段、默认值与
        import_common 一致。
        """
        import export_behavior_events as module

        assert module.build_dsn(db_url="postgresql://a:b@h/d") == "postgresql://a:b@h/d"
        assert (
            module.build_dsn(db_user="u", db_password="p")
            == "postgresql://u:p@localhost:5432/recsys"
        )
        assert module.build_dsn(db_user="u") == "postgresql://u@localhost:5432/recsys"
        monkeypatch.setenv("PG_DSN", "postgresql://env:env@h/env")
        assert module.build_dsn() == "postgresql://env:env@h/env"
        monkeypatch.delenv("PG_DSN", raising=False)
        assert (
            module.build_dsn() == "postgresql://recsys:recsys123@localhost:5432/recsys"
        )


# --- 端到端（tmp_path 夹具；取代上面的占位类） ---


def _run_pit_cli(
    tmp_path: Path,
    limit: int | None = None,
    users: bool = False,
    out_name: str = "samples.jsonl",
) -> Path:
    """写输入文件并跑 pit_join CLI，返回输出路径。"""
    events_path = write_jsonl(
        tmp_path / "events.jsonl",
        [
            event("u1", 1, "like", 1000),
            event("u1", 1, "view", 2000),
            event("u2", 2, "view", 1500),
            event("u2", 2, "click", 2500),
        ],
    )
    notes_path = write_jsonl(
        tmp_path / "notes.jsonl",
        [note(1, category_id="catA", tags=["tech"]), note(2, category_id="catB")],
    )
    args = [
        "--events",
        str(events_path),
        "--notes",
        str(notes_path),
        "--out",
        str(tmp_path / out_name),
    ]
    if users:
        users_path = write_jsonl(
            tmp_path / "users.jsonl", [{"user_id": "u1", "registered_at_ms": 100}]
        )
        args += ["--users", str(users_path)]
    if limit is not None:
        args += ["--limit", str(limit)]
    assert pit_main(args) == 0
    return tmp_path / out_name


def test_cli_end_to_end_deterministic(tmp_path):
    """测试点：CLI 端到端同输入两次运行应逐字节一致，且 --limit 生效。

    预置：4 条事件 + 2 条笔记的临时 JSONL；步骤：连续两次全量运行比较字节，
    再以 limit=2 运行；预期：两次输出完全相同、共 4 行且时间升序、限流后仅
    剩最早 2 行。锁定管线确定性（无集合迭代序/哈希随机化泄漏）。
    """
    first = _run_pit_cli(tmp_path, out_name="samples_a.jsonl")
    second = _run_pit_cli(tmp_path, out_name="samples_b.jsonl")
    assert first.read_bytes() == second.read_bytes()
    lines = first.read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 4
    # 时间升序：u1/like(1000), u2/view(1500), u1/view(2000), u2/click(2500)
    assert [json.loads(line)["timestamp_ms"] for line in lines] == [
        1000,
        1500,
        2000,
        2500,
    ]

    limited = _run_pit_cli(tmp_path, limit=2)
    limited_lines = limited.read_text(encoding="utf-8").strip().splitlines()
    assert len(limited_lines) == 2
    assert [json.loads(line)["timestamp_ms"] for line in limited_lines] == [1000, 1500]


def test_cli_with_users_file_and_serialization_roundtrip(tmp_path):
    """测试点：users 文件可选；输出 JSON 应可反序列化且特征可无损还原 float32。

    预置：附带 users.jsonl 的端到端运行；步骤：逐行解析输出样本；预期：
    features 长度 50、float64 视图与 float32 往返逐位相等、标签 ctr 为 int
    而非浮点。保证下游训练可直接消费导出文件。
    """
    out = _run_pit_cli(tmp_path, users=True)
    for line in out.read_text(encoding="utf-8").strip().splitlines():
        sample = json.loads(line)
        assert len(sample["features"]) == 50
        assert np.array_equal(
            np.asarray(sample["features"], dtype=np.float64),
            np.asarray(sample["features"], dtype=np.float32).astype(np.float64),
        )
        assert isinstance(sample["labels"]["ctr"], int)
