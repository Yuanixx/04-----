#!/usr/bin/env python3
"""生成确定性的合成行为流，供端到端训练流水线在 CI 中复现。

用途与边界：
- 产物只用于验证「导出 → PIT Join → 训练 → 评估 → 制品」整条链路可执行，
  不是效果报告，也不代表任何真实用户分布；训练脚本生成的 ``artifact_metadata``
  会记录 ``data_source=pipeline_fixture``，禁止据此宣称线上收益。
- 数据生成完全由 ``--seed`` 决定：同一 seed 在同一 Python/NumPy 版本下逐字节一致。
- 行为语义与线上一致：先曝光（``view``），再按兴趣匹配度、笔记先验 CTR 和时效
  以条件概率产生点击与后续互动；因此 ``label_ctr`` 与 coarse-v1 特征之间含有可学习
  信号，模型 AUC 应当显著高于 0.5，否则说明管线或特征契约被破坏。

输出（``--out`` 目录）：
- ``interactions.csv``：9 列规范交互 + 六目标 ``label_*`` 列，供
  ``train_xgboost`` / ``train_dcnv2`` / ``train_two_tower`` / ``train_svd`` 直接读取。
- ``events.jsonl``：``pit_join.py`` 的事件输入（含 ``meta.dwell_time``）。
- ``notes.jsonl`` / ``users.jsonl``：``pit_join.py`` 的物料与用户静态输入。
- ``fixture_manifest.json``：记录 seed、规模、生成参数与各文件 SHA256，便于复现。

运行示例::

    python ml/scripts/pipeline_fixture.py --out /tmp/recsys-fixture --seed 20261205
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Sequence

# 生成参数默认值与 CI 规模：足够让四个模型在 1-2 分钟内收敛出可判别的 AUC，
# 又不至于让 CPU runner 超时。
DEFAULT_USERS = 240
DEFAULT_NOTES = 720
DEFAULT_DAYS = 21
DEFAULT_SEED = 20261205
CATEGORY_POOL = [f"cat-{index:02d}" for index in range(12)]
TAG_POOL = [f"tag-{index:02d}" for index in range(40)]
DWELL_THRESHOLD_SECONDS = 3.0

# 事件类型与六目标标签的映射：view 只产生曝光行，其余事件各自点亮一个标签。
LABEL_BY_EVENT = {
    "click": "label_ctr",
    "like": "label_like",
    "collect": "label_collect",
    "comment": "label_comment",
    "share": "label_share",
    "dwell": "label_dwell",
}
LABEL_COLUMNS = [
    "label_ctr",
    "label_like",
    "label_collect",
    "label_dwell",
    "label_comment",
    "label_share",
]


def _weighted_choice(rng: random.Random, items: Sequence[Any], weights: Sequence[float]) -> Any:
    """按权重做一次确定性抽样；权重必须与 items 等长且非负。"""
    total = sum(weights)
    if total <= 0:
        return rng.choice(list(items))
    threshold = rng.random() * total
    cumulative = 0.0
    for item, weight in zip(items, weights):
        cumulative += weight
        if threshold <= cumulative:
            return item
    return items[-1]


def _build_users(rng: random.Random, count: int) -> list[dict[str, Any]]:
    """构造用户画像：每个用户 1-3 个偏好类目与 3-8 个兴趣标签。"""
    users: list[dict[str, Any]] = []
    for index in range(1, count + 1):
        preferred = rng.sample(CATEGORY_POOL, k=rng.randint(1, 3))
        tags = rng.sample(TAG_POOL, k=rng.randint(3, 8))
        users.append(
            {
                "user_id": f"u{index:05d}",
                "preferred_categories": preferred,
                "interest_tags": tags,
                # 活跃度决定该用户在时间轴上的出现频率，长尾分布更接近真实社区。
                "activity_weight": round(rng.paretovariate(1.6), 4),
            }
        )
    return users


def _build_notes(
    rng: random.Random,
    count: int,
    users: Sequence[dict[str, Any]],
    start: datetime,
    days: int,
) -> list[dict[str, Any]]:
    """构造物料：类目、标签、作者、发布时间与内容长度都参与后续特征。"""
    candidates = [user["user_id"] for user in users]
    notes: list[dict[str, Any]] = []
    for index in range(1, count + 1):
        category = rng.choice(CATEGORY_POOL)
        # 标签与类目有一定相关性，避免标签完全独立导致 tag_matches 无信息量。
        related_tags = [tag for tag in TAG_POOL if tag.split("-")[1] < "20"]
        tags = rng.sample(related_tags if category < "cat-06" else TAG_POOL, k=rng.randint(2, 5))
        created = start + timedelta(
            seconds=rng.randint(0, max(days - 1, 1) * 86400)
        )
        notes.append(
            {
                "note_id": f"n{index:05d}",
                "category_id": category,
                "tags": tags,
                "author_id": rng.choice(candidates),
                "created_at": created,
                # 内容质量先验：决定笔记被点击的基础概率，模型只能通过统计特征间接学到。
                "quality": round(rng.betavariate(2.0, 5.0), 4),
                "image_count": rng.randint(1, 9),
                "content_length": rng.randint(40, 900),
            }
        )
    return notes


def _click_probability(
    user: dict[str, Any],
    note: dict[str, Any],
    event_time: datetime,
    category_stats: dict[str, list[int]],
) -> float:
    """给定用户与笔记的点击概率，含兴趣匹配、标签重合、时效与笔记先验。

    参数与 coarse-v1 特征同源（类目兴趣、标签匹配、age_hours、类目 CTR），
    因此训练样本中存在可被模型识别的条件信号，而不是纯噪声。
    """
    interest = 1.0 if note["category_id"] in user["preferred_categories"] else 0.0
    tag_overlap = len(set(note["tags"]) & set(user["interest_tags"])) / max(
        len(note["tags"]), 1
    )
    age_hours = max((event_time - note["created_at"]).total_seconds() / 3600.0, 0.0)
    freshness = 0.5 ** (age_hours / (24.0 * 7))
    exposures, clicks = category_stats.get(note["category_id"], [0, 0])
    category_ctr = (clicks + 5.0) / (exposures + 100.0)
    probability = (
        0.02
        + 0.22 * interest
        + 0.18 * tag_overlap
        + 0.10 * note["quality"]
        + 0.08 * freshness
        + 0.20 * category_ctr
    )
    return min(max(probability, 0.005), 0.95)


def generate(
    out_dir: Path,
    users_count: int,
    notes_count: int,
    days: int,
    seed: int,
) -> dict[str, Any]:
    """生成全部产物并返回 manifest 字典。

    Args:
        out_dir: 输出目录，不存在时创建。
        users_count: 用户数量。
        notes_count: 笔记数量。
        days: 行为时间窗跨度（天）。
        seed: 随机种子，决定全部抽样。

    Returns:
        dict: 含规模、种子与各文件 SHA256 的 manifest。

    Note:
        副作用：写入 ``interactions.csv``、``events.jsonl``、``notes.jsonl``、
        ``users.jsonl`` 与 ``fixture_manifest.json``。
    """
    rng = random.Random(seed)
    out_dir.mkdir(parents=True, exist_ok=True)

    start = datetime(2026, 9, 1, tzinfo=timezone.utc)
    users = _build_users(rng, users_count)
    notes = _build_notes(rng, notes_count, users, start, days)
    notes_by_category: dict[str, list[dict[str, Any]]] = {}
    for note in notes:
        notes_by_category.setdefault(note["category_id"], []).append(note)

    user_ids = [user["user_id"] for user in users]
    user_weights = [user["activity_weight"] for user in users]
    users_by_id = {user["user_id"]: user for user in users}

    # 按小时推进时间轴：每小时抽取一批活跃用户，每人产生一次曝光及其后续互动。
    interactions: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    category_stats: dict[str, list[int]] = {}
    hours = days * 24
    for hour in range(hours):
        event_time = start + timedelta(hours=hour)
        # 夜间活跃度下降，让 hour_utc / weekend 特征带有时段信号。
        local_hour = (event_time.hour + 8) % 24
        active_multiplier = 0.35 if local_hour < 6 else 1.0
        batch = max(int(rng.randint(6, 14) * active_multiplier), 1)
        for _ in range(batch):
            user_id = _weighted_choice(rng, user_ids, user_weights)
            user = users_by_id[user_id]
            # 70% 概率从偏好类目抽笔记，其余探索全量池，制造兴趣信号与探索行为。
            if rng.random() < 0.7:
                pool = [
                    note
                    for category in user["preferred_categories"]
                    for note in notes_by_category.get(category, [])
                ]
                pool = pool or notes
            else:
                pool = notes
            note = rng.choice(pool)
            timestamp = int(event_time.timestamp() + rng.randint(0, 3599))
            category = note["category_id"]
            stats = category_stats.setdefault(category, [0, 0])
            stats[0] += 1

            interactions.append(
                {
                    "user_id": user_id,
                    "note_id": note["note_id"],
                    "event_type": "view",
                    "timestamp": timestamp,
                    "position": rng.randint(1, 30),
                    "dwell_time": 0.0,
                    "category_id": category,
                    "author_id": note["author_id"],
                    "device_id": rng.choice(["ios", "android", "web"]),
                }
            )
            events.append(
                {
                    "user_id": user_id,
                    "note_id": note["note_id"],
                    "event_type": "view",
                    "timestamp_ms": timestamp * 1000,
                    "meta": {"position": rng.randint(1, 30)},
                }
            )

            if rng.random() >= _click_probability(user, note, event_time, category_stats):
                continue
            stats[1] += 1
            click_time = timestamp + rng.randint(1, 120)
            interactions.append(
                {
                    "user_id": user_id,
                    "note_id": note["note_id"],
                    "event_type": "click",
                    "timestamp": click_time,
                    "position": rng.randint(1, 30),
                    "dwell_time": 0.0,
                    "category_id": category,
                    "author_id": note["author_id"],
                    "device_id": rng.choice(["ios", "android", "web"]),
                }
            )
            events.append(
                {
                    "user_id": user_id,
                    "note_id": note["note_id"],
                    "event_type": "click",
                    "timestamp_ms": click_time * 1000,
                    "meta": {},
                }
            )

            dwell_seconds = round(rng.uniform(1.5, 45.0), 2)
            follow_ups: list[tuple[str, float]] = [
                ("dwell", 0.65),
                ("like", 0.30),
                ("collect", 0.12),
                ("comment", 0.06),
                ("share", 0.04),
            ]
            cursor = click_time
            for event_type, probability in follow_ups:
                if rng.random() >= probability:
                    continue
                cursor += rng.randint(1, 90)
                events.append(
                    {
                        "user_id": user_id,
                        "note_id": note["note_id"],
                        "event_type": event_type,
                        "timestamp_ms": cursor * 1000,
                        "meta": (
                            {"dwell_time": dwell_seconds}
                            if event_type == "dwell"
                            else {}
                        ),
                    }
                )
                interactions.append(
                    {
                        "user_id": user_id,
                        "note_id": note["note_id"],
                        "event_type": event_type,
                        "timestamp": cursor,
                        "position": rng.randint(1, 30),
                        "dwell_time": dwell_seconds if event_type == "dwell" else 0.0,
                        "category_id": category,
                        "author_id": note["author_id"],
                        "device_id": rng.choice(["ios", "android", "web"]),
                    }
                )

    interactions.sort(key=lambda row: (row["timestamp"], row["user_id"], row["note_id"]))
    events.sort(key=lambda row: (row["timestamp_ms"], row["user_id"], row["note_id"]))

    # 事件行只点亮自身对应标签；曝光行六个标签全 0，作为观测负样本。
    for row in interactions:
        label = LABEL_BY_EVENT.get(row["event_type"])
        for column in LABEL_COLUMNS:
            row[column] = 1 if column == label else 0

    interactions_path = out_dir / "interactions.csv"
    columns = [
        "user_id",
        "note_id",
        "event_type",
        "timestamp",
        "position",
        "dwell_time",
        "category_id",
        "author_id",
        "device_id",
        *LABEL_COLUMNS,
    ]
    with interactions_path.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(",".join(columns) + "\n")
        for row in interactions:
            handle.write(",".join(str(row[column]) for column in columns) + "\n")

    events_path = out_dir / "events.jsonl"
    with events_path.open("w", encoding="utf-8", newline="\n") as handle:
        for event in events:
            handle.write(json.dumps(event, ensure_ascii=False) + "\n")

    notes_path = out_dir / "notes.jsonl"
    with notes_path.open("w", encoding="utf-8", newline="\n") as handle:
        for note in notes:
            handle.write(
                json.dumps(
                    {
                        "note_id": note["note_id"],
                        "created_at_ms": int(note["created_at"].timestamp() * 1000),
                        "category_id": note["category_id"],
                        "tags": note["tags"],
                        "status": "APPROVED",
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )

    users_path = out_dir / "users.jsonl"
    with users_path.open("w", encoding="utf-8", newline="\n") as handle:
        for user in users:
            handle.write(
                json.dumps(
                    {
                        "user_id": user["user_id"],
                        "registered_at_ms": int(start.timestamp() * 1000),
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )

    def _sha256(path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        return digest.hexdigest()

    manifest = {
        "fixture_schema_version": "1.0",
        "data_source": "pipeline_fixture",
        "seed": seed,
        "scale": {
            "users": users_count,
            "notes": notes_count,
            "days": days,
            "events": len(events),
            "interactions": len(interactions),
        },
        "label_columns": LABEL_COLUMNS,
        "dwell_threshold_seconds": DWELL_THRESHOLD_SECONDS,
        "files": {
            name: _sha256(out_dir / name)
            for name in (
                "interactions.csv",
                "events.jsonl",
                "notes.jsonl",
                "users.jsonl",
            )
        },
        "notice": "合成数据，仅用于验证训练与评估链路可执行；不得作为效果证据。",
    }
    (out_dir / "fixture_manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return manifest


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(description="生成端到端训练流水线的确定性合成行为流")
    parser.add_argument("--out", type=Path, required=True, help="输出目录")
    parser.add_argument("--users", type=int, default=DEFAULT_USERS, help="用户数")
    parser.add_argument("--notes", type=int, default=DEFAULT_NOTES, help="笔记数")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS, help="时间窗天数")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="随机种子")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI 入口：生成产物并打印规模摘要。"""
    args = parse_args(argv)
    if args.users <= 0 or args.notes <= 0 or args.days <= 0:
        raise SystemExit("--users/--notes/--days 必须为正整数")
    manifest = generate(args.out, args.users, args.notes, args.days, args.seed)
    scale = manifest["scale"]
    print(
        f"fixture written to {args.out}: users={scale['users']} notes={scale['notes']} "
        f"events={scale['events']} interactions={scale['interactions']} seed={manifest['seed']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
