"""从已观测曝光事实构造确定性的 CTR 正负训练样本。

``behavior_event`` 每次曝光保存 ``click`` 或 ``view``；只有 view 可作负例，绝不从用户
未见物品中虚构负例。脚本从 ``backend/scripts`` 运行，读 PostgreSQL 并在训练样本目录
写 CSV 和来源 JSON。输出列遵循 ``CANONICAL_COLUMNS``，``label_ctr`` 中 click=1、
view=0，供 XGBoost、DCN-V2 与召回加载器共享。

应用 schema 无可信随机曝光标记，故 ``--use-rand`` 在 DB 访问前明确失败。固定种子使同一
有序输入可重复；CSV/JSON 覆盖写，但目录创建和两个文件写入不是原子事务。
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

import numpy as np
import pandas as pd

from import_common import DEFAULT_PG_DSN, get_pg_conn

# 训练样本目录：优先 DATASETS_DIR 环境变量；未设置时回退到仓库根 datasets/ 下，
# 与 import_common.DEFAULT_DATA_DIR 的默认根保持一致（修正早期 E:\factssets 笔误）。
DEFAULT_OUTPUT = (
    Path(os.getenv("DATASETS_DIR", str(Path(__file__).resolve().parents[2] / "datasets")))
    / "training_samples"
)
DEFAULT_NEG_RATIO = 3
RANDOM_SEED = 42
CANONICAL_COLUMNS = [
    "user_id",
    "note_id",
    "event_type",
    "timestamp",
    "position",
    "dwell_time",
    "category_id",
    "author_id",
    "device_id",
    "label_ctr",
]


def load_exposure_events(dsn: str = DEFAULT_PG_DSN) -> pd.DataFrame:
    """读取公开已审核笔记的 click/view 并映射为规范交互列。

    ``dsn`` 为 PostgreSQL 连接串；返回不含 ``label_ctr`` 的有序 DataFrame。SQL 将 ID
    转文本、时间转 epoch 秒并补默认值；仅查询，连接或 schema 异常传播。
    """
    query = """
        SELECT
            be.user_id::text AS user_id,
            be.note_id::text AS note_id,
            be.event_type,
            EXTRACT(EPOCH FROM be.timestamp)::bigint AS timestamp,
            COALESCE(be.position, 1) AS position,
            COALESCE(be.dwell_time, 0) AS dwell_time,
            COALESCE(n.category_id::text, '') AS category_id,
            n.user_id::text AS author_id,
            COALESCE(be.device_id, '') AS device_id
        FROM behavior_event be
        JOIN note n ON n.id = be.note_id
        WHERE be.event_type IN ('click', 'view')
          AND n.status = 'APPROVED'
          AND n.visibility = 'PUBLIC'
        ORDER BY be.timestamp, be.id
    """
    with get_pg_conn(dsn) as conn:
        return pd.read_sql(query, conn)


def sample_exposure_events(
    events: pd.DataFrame,
    neg_ratio: int = DEFAULT_NEG_RATIO,
    seed: int = RANDOM_SEED,
) -> pd.DataFrame:
    """保留全部 click，并按用户每个 click 至多抽取 ``neg_ratio`` 条真实 view。

    输入须具备除标签外的规范列且事件仅为 click/view；返回列序固定的新 DataFrame。
    负比例、缺列或未知事件抛 ``ValueError``。不执行 I/O，用户排序和 ``seed`` 保证确定性；
    无 click 的用户整体排除。
    """
    if neg_ratio < 0:
        raise ValueError("neg_ratio must be non-negative")
    required = set(CANONICAL_COLUMNS[:-1])
    missing = sorted(required - set(events.columns))
    if missing:
        raise ValueError(f"exposure events missing canonical columns: {missing}")

    facts = events.loc[:, CANONICAL_COLUMNS[:-1]].copy()
    facts["event_type"] = facts["event_type"].astype(str).str.strip().str.lower()
    unknown = sorted(set(facts["event_type"]) - {"click", "view"})
    if unknown:
        raise ValueError(f"expected only click/view exposure facts, found: {unknown}")
    facts["label_ctr"] = (facts["event_type"] == "click").astype(np.int8)

    # 每用户只在已观测 view 中无放回抽样，避免把未知未曝光物品误标成负例。
    rng = np.random.default_rng(seed)
    selected: list[pd.DataFrame] = []
    for user_id in sorted(facts["user_id"].astype(str).unique()):
        user_rows = facts[facts["user_id"].astype(str) == user_id]
        positives = user_rows[user_rows["label_ctr"] == 1]
        user_negatives = user_rows[user_rows["label_ctr"] == 0]
        if positives.empty:
            continue
        selected.append(positives)
        limit = min(len(user_negatives), len(positives) * neg_ratio)
        if limit:
            chosen = rng.choice(
                user_negatives.index.to_numpy(), size=limit, replace=False
            )
            selected.append(user_negatives.loc[np.sort(chosen)])

    if not selected:
        return pd.DataFrame(columns=CANONICAL_COLUMNS)
    negatives = pd.concat(selected, ignore_index=True)
    return (
        negatives.sample(frac=1, random_state=seed)
        .reset_index(drop=True)
        .loc[:, CANONICAL_COLUMNS]
    )


def build_negative_samples(
    neg_ratio: int = DEFAULT_NEG_RATIO,
    output_dir: Path = DEFAULT_OUTPUT,
    use_rand_exposure: bool = False,
) -> Path:
    """读取曝光、采样规范样本，并写出 CSV 与来源统计。

    ``neg_ratio`` 限制负正比，``output_dir`` 为目录；随机曝光参数为真时抛 ``ValueError``，
    无可用曝光对抛 ``RuntimeError``，其余 I/O 异常传播。返回 CSV 路径；固定种子下同一
    DB 快照内容可重复，覆盖写不是跨文件原子的。
    """
    if use_rand_exposure:
        raise ValueError(
            "--use-rand is unsupported: behavior_event has no verified randomized-exposure marker"
        )

    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    print("[1/3] 加载 click/view 曝光事实...")
    events = load_exposure_events()
    print(f"  曝光事实: {len(events):,}")

    print(f"[2/3] 按用户采样已曝光负例 (neg_ratio={neg_ratio})...")
    samples = sample_exposure_events(events, neg_ratio=neg_ratio)
    if samples.empty:
        raise RuntimeError("没有可用的 click + view 曝光对；请先采集真实曝光事件")

    # CSV 承载训练数据；JSON 同步声明负例来源及未使用未曝光/随机曝光的边界。
    output_path = output_dir / "train_samples.csv"
    samples.to_csv(output_path, index=False, lineterminator="\n")
    positives = int(samples["label_ctr"].sum())
    negatives = int(len(samples) - positives)

    stats = {
        "total_samples": int(len(samples)),
        "positive_clicks": positives,
        "negative_observed_views": negatives,
        "neg_ratio_limit": int(neg_ratio),
        "users": int(samples["user_id"].nunique()),
        "label_balance": positives / max(len(samples), 1),
        "negative_provenance": "behavior_event.event_type=view",
        "unexposed_negative_sampling": False,
        "randomized_exposure_claim": False,
        "seed": RANDOM_SEED,
    }
    stats_path = output_dir / "sample_stats.json"
    stats_path.write_text(
        json.dumps(stats, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    print("[3/3] 写出规范样本和来源统计...")
    print(f"  输出: {output_path}")
    print(f"  正例 click: {positives:,}; 负例 observed view: {negatives:,}")
    return output_path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="从真实曝光事实构造 CTR 正负样本")
    parser.add_argument("--neg-ratio", type=int, default=DEFAULT_NEG_RATIO)
    parser.add_argument("--output-dir", default=None)
    parser.add_argument(
        "--use-rand",
        action="store_true",
        help="保留的兼容参数；当前 schema 无随机曝光标记，使用时会明确失败",
    )
    args = parser.parse_args()
    out = Path(args.output_dir) if args.output_dir else DEFAULT_OUTPUT
    build_negative_samples(args.neg_ratio, out, args.use_rand)
