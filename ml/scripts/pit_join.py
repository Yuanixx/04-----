"""Point-in-Time (PIT) Join 训练样本管线。

把行为事件流按事件时间逐条回放，为每个事件在【应用它之前】构造 ``(user_id, note_id)``
样本：特征只来自严格早于该事件时刻 ``t`` 的 previous events（不含 t 及之后），因此样本
没有未来泄露；同一毫秒的事件互相不可见（整组先取 before-t 快照、再整组按输入顺序
应用）。事件本身构成样本标签（click→ctr、like→like、collect→collect、
comment→comment、share→share、dwell 且 dwell_time>=3s→dwell；view 保留为全 0 的
观测负样本行）。

内部状态机（内存即可，规模=本仓库演示量级）按时间升序推进：
- 每 note：exposure/click/like/collect/comment/share/dwell 计数与 dwell 累计秒数。
  exposure 在每条事件上 +1，与 ``baseline_data._compute_entity_stats`` 的
  ``note_stats.exposure_count``（按行计数）语义一致。
- 每 user：活动事件数、最近 50 条行为（note_id 列表，队首最新，对应
  ``behavior-state-projector.ts`` 的 ``lpush + ltrim 0..49`` 语义）、最近 50 条类目、
  ``(user, category)`` 曝光/点击计数、tag 兴趣分（每条事件先对全部 tag 乘 0.99 衰减、
  低于 0.01 移除，再对当前 note 的 tag 各 +1.0，对应 ``decayAndUpdateUserTags``）。
- 全局：click 总数与事件总数，用于 before-t 的 ``global_ctr_prior``。

特征构造复用 ``scripts.baseline_data.build_coarse_feature_values``（coarse-v1 契约的
唯一公式权威，含 ``cross_hash_0..15`` 的 ``stable_hash`` 生成），本管线只负责把 before-t
状态映射为 ``feature_input``，因此 50 维索引与跨语言 golden 契约自动对齐。与批量
``build_coarse_feature_frame`` 的差异见文末“与 coarse-v1 契约的对接方式”。

运行示例：:

    python ml/scripts/pit_join.py \\
        --events events.jsonl --notes notes.jsonl --users users.jsonl \\
        --out samples.jsonl --limit 10000

输出每行：{user_id, note_id, timestamp_ms, features:[50 float32 精确值],
labels:{ctr,like,collect,dwell,comment,share}, meta:{event_type, state_snapshot_key}}。
数值先经 ``numpy.float32`` 舍入再序列化；同一输入输出逐字节相同（无随机）。
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

# 直接执行 ``python ml/scripts/pit_join.py`` 时把 ml 根加入导入路径，与
# ``tests/python/ml/conftest.py`` 的约定一致；作为 ``scripts.pit_join`` 导入时无副作用。
_ML_ROOT = Path(__file__).resolve().parent.parent
if str(_ML_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ROOT))

from scripts.baseline_data import (  # noqa: E402 - 需先插入 ml 根到 sys.path
    COARSE_DIM,
    DEFAULT_BUCKET_FILL,
    DEFAULT_CTR_PRIOR,
    DEFAULT_RECALL_SCORE,
    DEFAULT_RECENT_CAT_SIM,
    DEFAULT_TAG_MATCH,
    EVENT_LABELS,
    build_coarse_feature_values,
)

# 与 backend/ts-app/src/behavior/behavior-state-projector.ts 对齐的常量
RECENT_ACTIONS_LIMIT = 50
TAG_DECAY_FACTOR = 0.99
TAG_REMOVE_THRESHOLD = 0.01
# PIT 管线约定的 dwell 正样本阈值（秒）；批量管线的 DWELL_POSITIVE_SECONDS=15.0 不同
DWELL_POSITIVE_SECONDS_PIT = 3.0

# behavior_event 的合法事件类型；其余直接拒，与 baseline_data 的“脏数据直接拒”一致
PIT_EVENT_TYPES = frozenset(
    {"like", "click", "view", "collect", "comment", "share", "dwell"}
)


def _note_key(value: Any) -> str:
    """note/user 的规范字符串键，events 与 notes 文件里的数值/字符串 ID 统一归一。"""
    return str(value)


class PitStateMachine:
    """按时间回放行为事件、维护 before-t 状态的纯内存状态机。

    对每个事件先调用 ``before_t_features``/``before_t_labels`` 构造样本（此刻状态不含
    该事件），再调用 ``apply`` 把事件累积进状态。状态计数语义与
    ``baseline_data._compute_entity_stats`` 及 ``behavior-state-projector.ts`` 对齐。
    """

    def __init__(
        self,
        notes: Mapping[str, Mapping[str, Any]],
        users: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        """初始化空状态机；所有计数在回放过程中惰性增长。

        Args:
            notes: ``note_id -> 笔记属性`` 映射，提供类目/标签等静态特征来源。
            users: 可选的 ``user_id -> 用户属性`` 映射（如注册时间），缺省为空。

        Note:
            纯内存初始化，无 I/O；状态字典随 apply 调用按需创建。
        """
        self.notes = notes
        self.users = users or {}
        # note_id -> 计数
        self.note_stats: dict[str, dict[str, float]] = {}
        # user_id -> 用户侧状态
        self.user_stats: dict[str, dict[str, Any]] = {}
        self.global_event_count = 0
        self.global_click_count = 0

    # --- 状态初始化 ---

    def _note_state(self, note_id: str) -> dict[str, float]:
        """取指定笔记的计数状态，不存在时以全零计数惰性初始化。

        Args:
            note_id: 笔记标识。

        Returns:
            dict: 含曝光/点击/like/collect/comment/share/dwell 计数与总停留
            秒数的可变字典；调用方直接在其上累加。

        Note:
            副作用是可能向 ``self.note_stats`` 写入新键。
        """
        state = self.note_stats.get(note_id)
        if state is None:
            state = {
                "exposure_count": 0,
                "click_count": 0,
                "like_count": 0,
                "collect_count": 0,
                "comment_count": 0,
                "share_count": 0,
                "dwell_count": 0,
                "total_dwell_seconds": 0.0,
            }
            self.note_stats[note_id] = state
        return state

    def _user_state(self, user_id: str) -> dict[str, Any]:
        """取指定用户的行为状态，不存在时以空结构惰性初始化。

        Args:
            user_id: 用户标识。

        Returns:
            dict: 含活跃计数、定长 recent_actions/recent_cats 双端队列、类目
            曝光/点击 Counter 与 tag 兴趣分字典的可变状态。

        Note:
            副作用是可能向 ``self.user_stats`` 写入新键；deque 的 maxlen 由
            RECENT_ACTIONS_LIMIT 决定，与线上 Redis lpush+ltrim 截断语义一致。
        """
        state = self.user_stats.get(user_id)
        if state is None:
            state = {
                "activity_count": 0,
                "recent_actions": deque(maxlen=RECENT_ACTIONS_LIMIT),
                "recent_cats": deque(maxlen=RECENT_ACTIONS_LIMIT),
                "category_exposure": Counter(),
                "category_clicks": Counter(),
                "tag_interests": {},
            }
            self.user_stats[user_id] = state
        return state

    # --- before-t 样本构造（不得调用 apply） ---

    def global_ctr_prior(self) -> float:
        """此前所有事件的全局 CTR，作为贝叶斯先验；无事件时用契约默认值。"""
        if self.global_event_count > 0:
            return self.global_click_count / self.global_event_count
        return DEFAULT_CTR_PRIOR

    def before_t_features(self, event: Mapping[str, Any]) -> np.ndarray:
        """构造事件时刻 t 之前（不含 t）的 coarse-v1 50 维特征向量（float32）。"""
        uid = _note_key(event["user_id"])
        nid = _note_key(event["note_id"])
        note = self.notes.get(nid)
        if note is None:
            raise ValueError(f"note_id={nid} 不在 notes.jsonl 中，无法构造物料静态特征")
        category = str(note.get("category_id", ""))
        timestamp_ms = int(event["timestamp_ms"])

        note_state = self._note_state(nid)
        user_state = self._user_state(uid)

        dt = datetime.fromtimestamp(timestamp_ms / 1000.0, tz=timezone.utc)
        hour_utc = dt.hour
        weekend = dt.weekday() >= 5

        created_ms = note.get("created_at_ms")
        age_hours = (
            max((timestamp_ms - int(created_ms)) / 3_600_000.0, 0.0)
            if created_ms is not None
            else 0.0
        )

        # 最近类目相似度：最近 50 条行为的类目占比分布（频次降序，同频按类目字符串升序），
        # 少于 5 个类目时其余槽位用契约默认值；无最近行为时全为默认值。
        recent_cats = user_state["recent_cats"]
        if recent_cats:
            total = len(recent_cats)
            top = sorted(
                Counter(recent_cats).items(), key=lambda kv: (-kv[1], str(kv[0]))
            )
            similarities = [count / total for _, count in top[:5]]
            while len(similarities) < 5:
                similarities.append(DEFAULT_RECENT_CAT_SIM)
        else:
            similarities = [DEFAULT_RECENT_CAT_SIM] * 5

        # tag 匹配：当前 note 的 tags（最多 5 个）在用户兴趣分中的值；无兴趣按契约默认 0。
        note_tags = [str(t).strip() for t in (note.get("tags") or []) if str(t).strip()]
        tag_matches = [
            user_state["tag_interests"].get(tag, DEFAULT_TAG_MATCH)
            for tag in note_tags[:5]
        ]
        while len(tag_matches) < 5:
            tag_matches.append(DEFAULT_TAG_MATCH)

        feature_input = {
            "user_id": uid,
            "note_id": nid,
            "category_id": category,
            "recall_score": DEFAULT_RECALL_SCORE,
            "user_activity_count": user_state["activity_count"],
            "exposure_count": note_state["exposure_count"],
            "click_count": note_state["click_count"],
            "like_count": note_state["like_count"],
            "collect_count": note_state["collect_count"],
            "comment_count": note_state["comment_count"],
            "global_ctr_prior": self.global_ctr_prior(),
            # notes.jsonl 契约没有 author 维度，作者侧特征按 0 曝光兜底（见文末偏差说明）
            "author_exposure_count": 0,
            "author_click_count": 0,
            "age_hours": age_hours,
            "user_category_exposure_count": user_state["category_exposure"][category],
            "user_category_click_count": user_state["category_clicks"][category],
            "image_count_bucket": DEFAULT_BUCKET_FILL,
            "content_length_bucket": DEFAULT_BUCKET_FILL,
            "hour_utc": hour_utc,
            "weekend": weekend,
            "recent_category_similarities": similarities,
            "tag_matches": tag_matches,
        }
        features = build_coarse_feature_values(feature_input)
        if len(features) != COARSE_DIM:
            raise AssertionError(f"coarse-v1 必须产出 {COARSE_DIM} 维特征")
        return np.asarray(features, dtype=np.float32)

    @staticmethod
    def before_t_labels(event: Mapping[str, Any]) -> dict[str, int]:
        """六目标 multi-hot 标签，由事件本身定义；view 保留为观测负样本（全 0）。"""
        event_type = str(event["event_type"]).strip().lower()
        meta = event.get("meta") or {}
        dwell_seconds = 0.0
        raw_dwell = meta.get("dwell_time", meta.get("watch_time"))
        try:
            dwell_seconds = float(raw_dwell) if raw_dwell is not None else 0.0
        except (TypeError, ValueError):
            dwell_seconds = 0.0
        labels = {
            "ctr": 1 if event_type == "click" else 0,
            "like": 1 if event_type == "like" else 0,
            "collect": 1 if event_type == "collect" else 0,
            "dwell": (
                1
                if event_type == "dwell" and dwell_seconds >= DWELL_POSITIVE_SECONDS_PIT
                else 0
            ),
            "comment": 1 if event_type == "comment" else 0,
            "share": 1 if event_type == "share" else 0,
        }
        if list(labels) != list(EVENT_LABELS):
            raise AssertionError("labels 键序必须与 EVENT_LABELS 一致")
        return labels

    # --- 事件累积（样本构造之后调用） ---

    def apply(self, event: Mapping[str, Any]) -> None:
        """把事件累积进 before-t 状态；保持与 before_t_features 相同的键归一。"""
        uid = _note_key(event["user_id"])
        nid = _note_key(event["note_id"])
        event_type = str(event["event_type"]).strip().lower()
        meta = event.get("meta") or {}

        note_state = self._note_state(nid)
        user_state = self._user_state(uid)

        note_state["exposure_count"] += 1
        if event_type == "click":
            note_state["click_count"] += 1
        elif event_type == "like":
            note_state["like_count"] += 1
        elif event_type == "collect":
            note_state["collect_count"] += 1
        elif event_type == "comment":
            note_state["comment_count"] += 1
        elif event_type == "share":
            note_state["share_count"] += 1
        elif event_type == "dwell":
            note_state["dwell_count"] += 1
            raw_dwell = meta.get("dwell_time", meta.get("watch_time"))
            try:
                note_state["total_dwell_seconds"] += (
                    float(raw_dwell) if raw_dwell is not None else 0.0
                )
            except (TypeError, ValueError):
                pass

        self.global_event_count += 1
        if event_type == "click":
            self.global_click_count += 1

        user_state["activity_count"] += 1
        # 最近行为：与 backend lpush + ltrim 0..49 相同（队首最新，只留 50 条）
        user_state["recent_actions"].appendleft(nid)
        category = str(self.notes[nid].get("category_id", ""))
        # backend 仅在类目存在时入 recent_cats，空类目不记录
        if category:
            user_state["recent_cats"].appendleft(category)
        user_state["category_exposure"][category] += 1
        if event_type == "click":
            user_state["category_clicks"][category] += 1

        # tag 兴趣：先全部乘 0.99 衰减、低于 0.01 移除，再对当前 note 的 tag 各 +1.0
        for tag, score in list(user_state["tag_interests"].items()):
            decayed = score * TAG_DECAY_FACTOR
            if decayed < TAG_REMOVE_THRESHOLD:
                del user_state["tag_interests"][tag]
            else:
                user_state["tag_interests"][tag] = decayed
        for tag in self.notes[nid].get("tags") or []:
            tag = str(tag).strip()
            if tag:
                user_state["tag_interests"][tag] = (
                    user_state["tag_interests"].get(tag, 0.0) + 1.0
                )


# --- 输入/输出 ---


def load_jsonl(path: Path | str) -> list[dict[str, Any]]:
    """读取 JSONL；跳过空行，非法 JSON 按文件与行号报错。"""
    rows: list[dict[str, Any]] = []
    for line_no, line in enumerate(
        Path(path).read_text(encoding="utf-8").splitlines(), start=1
    ):
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"{path}:{line_no} 不是合法 JSON: {exc}") from exc
        if not isinstance(row, dict):
            raise ValueError(f"{path}:{line_no} 必须是 JSON 对象")
        rows.append(row)
    return rows


def load_notes(path: Path | str) -> dict[str, dict[str, Any]]:
    """读取物料静态信息；note_id 统一为字符串键，tags 归一为去空字符串列表。"""
    notes: dict[str, dict[str, Any]] = {}
    for row in load_jsonl(path):
        nid = _note_key(row.get("note_id"))
        if not nid:
            raise ValueError("notes.jsonl 每行必须含非空 note_id")
        notes[nid] = {
            "created_at_ms": row.get("created_at_ms"),
            "category_id": row.get("category_id", ""),
            "tags": [
                str(tag).strip() for tag in (row.get("tags") or []) if str(tag).strip()
            ],
            "status": row.get("status", ""),
        }
    return notes


def load_users(path: Path | str | None) -> dict[str, dict[str, Any]]:
    """读取用户静态信息；当前仅作状态留存，coarse-v1 无消费该字段的特征。"""
    if path is None:
        return {}
    return {
        _note_key(row.get("user_id")): {"registered_at_ms": row.get("registered_at_ms")}
        for row in load_jsonl(path)
        if row.get("user_id") is not None
    }


def build_pit_samples(
    events: Sequence[Mapping[str, Any]],
    notes: Mapping[str, Mapping[str, Any]],
    users: Mapping[str, Mapping[str, Any]] | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """回放事件并构造 before-t 样本；``limit`` 只处理按时间排序后的前 N 条。

    事件按 ``(timestamp_ms, 输入顺序)`` 稳定排序后按时间戳分组处理：同一毫秒的事件
    互相不可见（严格 before-t，状态只含时间严格小于 t 的事件），整组先取 before-t
    快照再整组按输入顺序应用。同一输入输出逐字节确定。
    """
    ordered: list[tuple[int, int, Mapping[str, Any]]] = []
    for index, event in enumerate(events):
        event_type = str(event.get("event_type", "")).strip().lower()
        if event_type not in PIT_EVENT_TYPES:
            raise ValueError(
                f"不认识的事件类型: {event_type!r}，允许 {sorted(PIT_EVENT_TYPES)}"
            )
        if event.get("user_id") is None or event.get("note_id") is None:
            raise ValueError("events.jsonl 每行必须含 user_id 与 note_id")
        try:
            timestamp_ms = int(event["timestamp_ms"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("events.jsonl 每行必须含整数 timestamp_ms") from exc
        if timestamp_ms < 0:
            raise ValueError("timestamp_ms 不能为负")
        ordered.append((timestamp_ms, index, event))
    ordered.sort(key=lambda item: (item[0], item[1]))

    if limit is not None:
        if limit < 0:
            raise ValueError("--limit 不能为负")
        ordered = ordered[:limit]

    machine = PitStateMachine(notes, users)
    samples: list[dict[str, Any]] = []
    cursor = 0
    while cursor < len(ordered):
        timestamp_ms = ordered[cursor][0]
        end = cursor
        while end < len(ordered) and ordered[end][0] == timestamp_ms:
            end += 1
        group = ordered[cursor:end]
        # 整组先构造 before-t 快照：同毫秒事件互相不可见
        for _, _, event in group:
            features = machine.before_t_features(event)
            labels = machine.before_t_labels(event)
            uid = _note_key(event["user_id"])
            nid = _note_key(event["note_id"])
            samples.append(
                {
                    "user_id": uid,
                    "note_id": nid,
                    "timestamp_ms": int(event["timestamp_ms"]),
                    "features": [float(value) for value in features],
                    "labels": labels,
                    "meta": {
                        "event_type": str(event["event_type"]).strip().lower(),
                        "state_snapshot_key": f"{uid}|{nid}|{timestamp_ms}",
                    },
                }
            )
        # 整组再按输入顺序应用，累积进状态
        for _, _, event in group:
            machine.apply(event)
        cursor = end
    return samples


def write_samples_jsonl(
    samples: Sequence[Mapping[str, Any]], out_path: Path | str
) -> None:
    """按固定键序逐行写 JSONL，保证同输入输出逐字节一致。

    Args:
        samples: 样本字典序列（features/labels/meta 等键）。
        out_path: 输出文件路径；父目录不存在时自动创建。

    Note:
        副作用：创建或覆盖 ``out_path``；LF 行尾 + ensure_ascii=False 的
        序列化规则是 CLI 确定性测试的契约来源。
    """
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8", newline="\n") as handle:
        for sample in samples:
            handle.write(json.dumps(sample, ensure_ascii=False) + "\n")


# --- CLI ---


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析 CLI 参数；参数语义见 --help 文本。"""
    parser = argparse.ArgumentParser(
        description="Point-in-Time (PIT) join：按事件时间回放行为流，构造 before-t 训练样本"
    )
    parser.add_argument(
        "--events",
        required=True,
        type=Path,
        help="行为事件 JSONL（每行 {user_id,note_id,event_type,timestamp_ms,meta}）",
    )
    parser.add_argument(
        "--notes",
        required=True,
        type=Path,
        help="物料静态信息 JSONL（每行 {note_id,created_at_ms,category_id,tags,status}）",
    )
    parser.add_argument(
        "--users",
        type=Path,
        default=None,
        help="可选用户 JSONL（每行 {user_id,registered_at_ms}）",
    )
    parser.add_argument("--out", required=True, type=Path, help="输出样本 JSONL")
    parser.add_argument(
        "--limit", type=int, default=None, help="只处理按时间排序后的前 N 条事件"
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：加载事件/笔记/用户三路输入，构造 PIT 样本并写出 JSONL。"""
    args = parse_args(argv)
    events = load_jsonl(args.events)
    notes = load_notes(args.notes)
    users = load_users(args.users)
    samples = build_pit_samples(events, notes, users, limit=args.limit)
    write_samples_jsonl(samples, args.out)
    print(f"写出 {len(samples)} 条 PIT 样本到 {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
