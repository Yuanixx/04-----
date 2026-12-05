"""双塔侧的稠密特征：把训练窗口的曝光事实折算成用户/笔记向量。

为什么单独成模块：Qilin 的 ``category_id``/``author_id``/``device_id`` 三列全为空，
可用信号只剩曝光计数、六标签、位置、停留时长与时间戳。这些口径必须在一处定义并被
测试锁定，否则训练特征与线上特征会悄悄漂移。

设计原则：

1. **只用训练窗口的行**。调用方传进来的 ``data`` 必须是时间切分后的训练段，
   验证段的标签不能参与任何统计；
2. **计数一律对数归一**。旧实现用 ``exposures / 10000``，Qilin 的物品曝光中位数
   只有 8 次，折算后是 0.0008——特征近似常量，塔只能靠随机初始化的 id embedding
   记忆训练正例。换成 ``log1p(x)/log1p(N)`` 后，8 次曝光对应 0.23，才真正携带信号；
3. **转化率做贝叶斯平滑**。5 次曝光 1 次点击的原始 CTR 是 0.2，和 500 次曝光
   100 次点击的 0.2 可信度完全不同，直接喂原始比率会让长尾物品的噪声主导梯度；
4. **点击率按位置偏差做 IPS 纠偏**。深位曝光天然点击率低，未纠偏的 CTR 会把
   「排得靠前」误当成「内容好」；
5. 缺失列不影响其它列：合成数据没有 ``label_*`` 时回退 ``event_type``，没有
   ``request_id`` 时请求数按 0 处理。
"""

from __future__ import annotations

import math
from typing import Sequence

import numpy as np
import pandas as pd

from scripts.baseline_data import (
    DWELL_POSITIVE_SECONDS,
    positive_mask,
)
from scripts.exposure_bias import (
    DEFAULT_MAX_POSITION,
    DEFAULT_MAX_WEIGHT,
    estimate_propensity,
)

USER_FEATURE_DIM = 32
NOTE_FEATURE_DIM = 32

# 归一化分母：取数据集里这些计数的常见上界数量级，log1p 后落在 0~1。
LOG1P_EXPOSURES = math.log1p(10000.0)
LOG1P_UNIQUE_USERS = math.log1p(5000.0)
LOG1P_REQUESTS = math.log1p(5000.0)
LOG1P_DWELL = math.log1p(300.0)
LOG1P_LIFETIME_HOURS = math.log1p(168.0)
LOG1P_INTERACTIONS = math.log1p(1000.0)
LOG1P_UNIQUE_NOTES = math.log1p(500.0)
LOG1P_POSITIVES = math.log1p(100.0)
LOG1P_ACTIVE_DAYS = math.log1p(30.0)
LOG1P_ITEMS_PER_REQUEST = math.log1p(50.0)

# 转化率平滑强度：等价于给每个物品/用户加 10 条先验曝光。
RATE_PRIOR_COUNT = 10.0
# 小时偏好分桶：4 小时一桶，覆盖一天的 6 段。
HOUR_BUCKETS = 6
SECONDS_PER_DAY = 86400.0
SECONDS_PER_WEEK = 7 * SECONDS_PER_DAY

# 事件类型回退口径：数据没有 label_* 列时按事件类型判定对应行为。
_LABEL_EVENTS = {
    "like": ("like",),
    "collect": ("collect",),
    "comment": ("comment",),
    "share": ("share",),
}


def _numeric(frame: pd.DataFrame, column: str, default: float = 0.0) -> np.ndarray:
    """读取数值列并用 ``default`` 填补缺失/非有限值，返回 float64 数组。"""
    if column not in frame.columns:
        return np.full(len(frame), default, dtype=np.float64)
    values = pd.to_numeric(frame[column], errors="coerce").to_numpy(dtype=np.float64)
    return np.where(np.isfinite(values), values, default)


def _label_indicator(frame: pd.DataFrame, name: str) -> np.ndarray:
    """取某一行为的 0/1 指示数组。

    优先用曝光级 ``label_<name>``（Qilin 口径），缺列时回退 ``event_type``；
    dwell 在两种口径下都额外承认「停留时长达到阈值」，因为部分数据只给时长。
    """
    column = f"label_{name}"
    if column in frame.columns:
        indicator = _numeric(frame, column, 0.0) > 0.0
    elif name == "ctr":
        indicator = (
            frame["event_type"].astype(str) == "click"
        ).to_numpy() if "event_type" in frame.columns else np.zeros(len(frame), dtype=bool)
    elif name == "dwell":
        indicator = np.zeros(len(frame), dtype=bool)
    else:
        events = _LABEL_EVENTS[name]
        indicator = (
            frame["event_type"].astype(str).isin(events).to_numpy()
            if "event_type" in frame.columns
            else np.zeros(len(frame), dtype=bool)
        )
    if name == "dwell":
        dwell_positive = _numeric(frame, "dwell_time", 0.0) >= DWELL_POSITIVE_SECONDS
        indicator = indicator | dwell_positive
    return indicator.astype(np.float64)


def _log_scaled(values: np.ndarray, denominator: float) -> np.ndarray:
    """``log1p(max(x,0))/log1p(N)`` 并裁到 [0,1]，把长尾计数压进同一量纲。"""
    clipped = np.clip(np.nan_to_num(values, nan=0.0, posinf=0.0, neginf=0.0), 0.0, None)
    return np.clip(np.log1p(clipped) / denominator, 0.0, 1.0)


def _smoothed_rate(
    positives: np.ndarray,
    totals: np.ndarray,
    *,
    prior_mean: float,
    prior_count: float = RATE_PRIOR_COUNT,
) -> np.ndarray:
    """向量化贝叶斯平滑：``(y + prior*count) / (n + count)``，与标量版同式。"""
    positives = np.nan_to_num(positives, nan=0.0)
    totals = np.maximum(np.nan_to_num(totals, nan=0.0), 0.0)
    rate = (positives + prior_mean * prior_count) / (totals + prior_count)
    return np.clip(rate, 0.0, 1.0)


def _request_keys(frame: pd.DataFrame) -> np.ndarray:
    """请求标识；缺失时退化为行号，避免把整张表当成同一次请求。"""
    if "request_id" in frame.columns:
        return frame["request_id"].astype(str).to_numpy()
    return np.arange(len(frame)).astype(str)


def _position_weights(frame: pd.DataFrame) -> np.ndarray:
    """按位置偏差模型的倒数检视概率给每条曝光加权；无法估计时退化为等权。

    收敛到「每个位置桶一个权重」的查表实现：962k 行逐行调用
    ``propensity_for`` 是纯 Python 循环，明显慢于按桶取值。
    """
    positions = _numeric(frame, "position", 1.0)
    buckets = np.clip(
        np.nan_to_num(positions, nan=1.0, posinf=1.0, neginf=1.0).astype(np.int64),
        1,
        DEFAULT_MAX_POSITION,
    )
    try:
        model = estimate_propensity(frame)
    except ValueError:
        return np.ones(len(frame), dtype=np.float64)
    lookup = np.ones(DEFAULT_MAX_POSITION, dtype=np.float64)
    for bucket in range(1, DEFAULT_MAX_POSITION + 1):
        propensity = model.propensity_for(bucket)
        lookup[bucket - 1] = 1.0 / propensity if propensity > 0 else 1.0
    weights = np.minimum(lookup[buckets - 1], DEFAULT_MAX_WEIGHT)
    return np.where(np.isfinite(weights), weights, 1.0)


def _working_frame(data: pd.DataFrame) -> pd.DataFrame:
    """把规范化交互表压成特征聚合需要的紧凑列集合（只读，不修改入参）。"""
    frame = pd.DataFrame(
        {
            "user": data["user_id"].astype(str).to_numpy(),
            "note": data["note_id"].astype(str).to_numpy(),
            "request": _request_keys(data),
            "position": _numeric(data, "position", 1.0),
            "dwell": _numeric(data, "dwell_time", 0.0),
            "timestamp": _numeric(data, "timestamp", 0.0),
            "ctr": _label_indicator(data, "ctr"),
            "like": _label_indicator(data, "like"),
            "collect": _label_indicator(data, "collect"),
            "comment": _label_indicator(data, "comment"),
            "share": _label_indicator(data, "share"),
            "dwell_pos": _label_indicator(data, "dwell"),
            "positive": positive_mask(data).astype(np.float64),
        }
    )
    frame["weight"] = _position_weights(data)
    frame["weighted_click"] = frame["ctr"] * frame["weight"]
    frame["weighted_positive"] = frame["positive"] * frame["weight"]
    return frame


def _reindexed(aggregated: pd.DataFrame, values: Sequence[str]) -> pd.DataFrame:
    """按词表顺序重排聚合结果，缺失组合补 0（该物品/用户没有曝光）。"""
    index = pd.Index(values, name=aggregated.index.name)
    return aggregated.reindex(index).fillna(0.0)


def build_note_features(
    data: pd.DataFrame, note_values: Sequence[str]
) -> np.ndarray:
    """构造笔记侧 32 维稠密特征。

    Args:
        data: 时间切分后的训练段交互表，一行一次曝光。
        note_values: 物品词表（字符串），输出行序与它严格一致。

    Returns:
        np.ndarray: ``[len(note_values), 32]`` float32，全部落在 [0,1]。
        维度含义见函数内的分组注释；16~31 维在 Qilin 这种无内容元数据的数据集上
        保持 0，为后续接入类目/作者/文本特征预留。

    Note:
        只做只读聚合，不修改 ``data``；同一输入与同一词表下结果确定。
    """
    if NOTE_FEATURE_DIM != 32:
        raise ValueError("笔记特征维度契约必须是 32")
    work = _working_frame(data)
    grouped = work.groupby("note", sort=False)
    aggregated = grouped.agg(
        exposures=("user", "size"),
        unique_users=("user", "nunique"),
        requests=("request", "nunique"),
        ctr=("ctr", "mean"),
        like=("like", "mean"),
        collect=("collect", "mean"),
        comment=("comment", "mean"),
        share=("share", "mean"),
        dwell_pos=("dwell_pos", "mean"),
        dwell_mean=("dwell", "mean"),
        position=("position", "mean"),
        positives=("positive", "mean"),
        weight_sum=("weight", "sum"),
        weighted_click=("weighted_click", "sum"),
        first_seen=("timestamp", "min"),
        last_seen=("timestamp", "max"),
    )
    table = _reindexed(aggregated, note_values)

    exposures = table["exposures"].to_numpy(dtype=np.float64)
    unique_users = table["unique_users"].to_numpy(dtype=np.float64)
    global_ctr = float(work["ctr"].mean()) if len(work) else 0.0
    global_positive = float(work["positive"].mean()) if len(work) else 0.0
    global_dwell_pos = float(work["dwell_pos"].mean()) if len(work) else 0.0
    global_like = float(work["like"].mean()) if len(work) else 0.0
    global_collect = float(work["collect"].mean()) if len(work) else 0.0
    global_comment = float(work["comment"].mean()) if len(work) else 0.0
    global_share = float(work["share"].mean()) if len(work) else 0.0
    max_timestamp = float(table["last_seen"].max()) if len(table) else 0.0

    features = np.zeros((len(note_values), NOTE_FEATURE_DIM), dtype=np.float32)
    # 0~2 规模：曝光、去重用户、请求覆盖，全部对数归一。
    features[:, 0] = _log_scaled(exposures, LOG1P_EXPOSURES)
    features[:, 1] = _log_scaled(unique_users, LOG1P_UNIQUE_USERS)
    features[:, 2] = _log_scaled(table["requests"].to_numpy(), LOG1P_REQUESTS)
    # 3~4 点击质量：原始平滑 CTR 与按位置偏差纠偏后的 CTR。
    features[:, 3] = _smoothed_rate(
        table["ctr"].to_numpy() * exposures, exposures, prior_mean=global_ctr
    )
    weight_sum = table["weight_sum"].to_numpy(dtype=np.float64)
    features[:, 4] = _smoothed_rate(
        table["weighted_click"].to_numpy(),
        weight_sum,
        prior_mean=global_ctr,
    )
    # 5~9 六标签转化：like/collect/comment/share/dwell 各自按全局先验平滑。
    features[:, 5] = _smoothed_rate(
        table["like"].to_numpy() * exposures, exposures, prior_mean=global_like
    )
    features[:, 6] = _smoothed_rate(
        table["collect"].to_numpy() * exposures, exposures, prior_mean=global_collect
    )
    features[:, 7] = _smoothed_rate(
        table["comment"].to_numpy() * exposures, exposures, prior_mean=global_comment
    )
    features[:, 8] = _smoothed_rate(
        table["share"].to_numpy() * exposures, exposures, prior_mean=global_share
    )
    features[:, 9] = _smoothed_rate(
        table["dwell_pos"].to_numpy() * exposures, exposures, prior_mean=global_dwell_pos
    )
    # 10~13 内容消费：停留时长、平均位置、新鲜度、生命周期。
    features[:, 10] = _log_scaled(table["dwell_mean"].to_numpy(), LOG1P_DWELL)
    features[:, 11] = np.clip(table["position"].to_numpy() / 10.0, 0.0, 1.0)
    age_days = (max_timestamp - table["last_seen"].to_numpy()) / SECONDS_PER_DAY
    features[:, 12] = np.exp(-np.clip(age_days, 0.0, None) / 7.0)
    lifetime_hours = (
        table["last_seen"].to_numpy() - table["first_seen"].to_numpy()
    ) / 3600.0
    features[:, 13] = _log_scaled(lifetime_hours, LOG1P_LIFETIME_HOURS)
    # 14~15 互动质量：综合正反馈率、正反馈覆盖广度。
    features[:, 14] = _smoothed_rate(
        table["positives"].to_numpy() * exposures, exposures, prior_mean=global_positive
    )
    features[:, 15] = _smoothed_rate(
        table["positives"].to_numpy() * exposures,
        unique_users,
        prior_mean=global_positive,
    )
    return np.nan_to_num(features, nan=0.0, posinf=0.0, neginf=0.0)


def build_user_features(
    data: pd.DataFrame, user_values: Sequence[str]
) -> np.ndarray:
    """构造用户侧 32 维稠密特征。

    Args:
        data: 时间切分后的训练段交互表。
        user_values: 用户词表（字符串），输出行序与它严格一致。

    Returns:
        np.ndarray: ``[len(user_values), 32]`` float32，全部落在 [0,1]。
        0~16 维是活跃度/质量/位置偏差/新鲜度，17~22 维是 4 小时粒度的时间偏好，
        23 维是周末偏好，24~31 维预留给未来的设备与社交特征。
    """
    if USER_FEATURE_DIM != 32:
        raise ValueError("用户特征维度契约必须是 32")
    work = _working_frame(data)
    day_keys = (work["timestamp"] // SECONDS_PER_DAY).astype(np.int64)
    hour_keys = ((work["timestamp"] % SECONDS_PER_DAY) // 3600).astype(np.int64)
    hour_bucket = np.minimum(hour_keys // (24 // HOUR_BUCKETS), HOUR_BUCKETS - 1)
    work["day"] = day_keys
    work["hour_bucket"] = hour_bucket
    work["weekend"] = (day_keys % 7 >= 5).astype(np.float64)

    grouped = work.groupby("user", sort=False)
    aggregated = grouped.agg(
        interactions=("note", "size"),
        unique_notes=("note", "nunique"),
        requests=("request", "nunique"),
        ctr=("ctr", "mean"),
        like=("like", "mean"),
        collect=("collect", "mean"),
        comment=("comment", "mean"),
        share=("share", "mean"),
        dwell_pos=("dwell_pos", "mean"),
        dwell_mean=("dwell", "mean"),
        position=("position", "mean"),
        positives=("positive", "mean"),
        active_days=("day", "nunique"),
        weight_sum=("weight", "sum"),
        weighted_click=("weighted_click", "sum"),
        weighted_positive=("weighted_positive", "sum"),
        last_seen=("timestamp", "max"),
        weekend=("weekend", "mean"),
    )
    table = _reindexed(aggregated, user_values)

    interactions = table["interactions"].to_numpy(dtype=np.float64)
    unique_notes = table["unique_notes"].to_numpy(dtype=np.float64)
    requests = table["requests"].to_numpy(dtype=np.float64)
    global_ctr = float(work["ctr"].mean()) if len(work) else 0.0
    global_positive = float(work["positive"].mean()) if len(work) else 0.0
    global_dwell_pos = float(work["dwell_pos"].mean()) if len(work) else 0.0
    global_like = float(work["like"].mean()) if len(work) else 0.0
    global_collect = float(work["collect"].mean()) if len(work) else 0.0
    global_comment = float(work["comment"].mean()) if len(work) else 0.0
    global_share = float(work["share"].mean()) if len(work) else 0.0
    max_timestamp = float(table["last_seen"].max()) if len(table) else 0.0
    weight_sum = table["weight_sum"].to_numpy(dtype=np.float64)

    features = np.zeros((len(user_values), USER_FEATURE_DIM), dtype=np.float32)
    # 0~3 活跃度：曝光量、去重笔记、请求数、每次请求曝光数。
    features[:, 0] = _log_scaled(interactions, LOG1P_INTERACTIONS)
    features[:, 1] = _log_scaled(unique_notes, LOG1P_UNIQUE_NOTES)
    features[:, 2] = _log_scaled(requests, LOG1P_REQUESTS)
    per_request = np.divide(interactions, np.maximum(requests, 1.0))
    features[:, 3] = _log_scaled(per_request, LOG1P_ITEMS_PER_REQUEST)
    # 4~5 点击倾向：平滑 CTR 与位置偏差纠偏后的 CTR。
    features[:, 4] = _smoothed_rate(
        table["ctr"].to_numpy() * interactions, interactions, prior_mean=global_ctr
    )
    features[:, 5] = _smoothed_rate(
        table["weighted_click"].to_numpy(),
        weight_sum,
        prior_mean=global_ctr,
    )
    # 6~10 消费深度与新鲜度：停留、位置、最近活跃、活跃天数、正反馈量。
    features[:, 6] = _log_scaled(table["dwell_mean"].to_numpy(), LOG1P_DWELL)
    features[:, 7] = np.clip(table["position"].to_numpy() / 10.0, 0.0, 1.0)
    recency_days = (max_timestamp - table["last_seen"].to_numpy()) / SECONDS_PER_DAY
    features[:, 8] = np.exp(-np.clip(recency_days, 0.0, None) / 7.0)
    features[:, 9] = _log_scaled(table["active_days"].to_numpy(), LOG1P_ACTIVE_DAYS)
    features[:, 10] = _log_scaled(
        table["positives"].to_numpy() * interactions, LOG1P_POSITIVES
    )
    # 11~15 互动偏好：各类行为的平滑发生率。
    features[:, 11] = _smoothed_rate(
        table["like"].to_numpy() * interactions, interactions, prior_mean=global_like
    )
    features[:, 12] = _smoothed_rate(
        table["collect"].to_numpy() * interactions,
        interactions,
        prior_mean=global_collect,
    )
    features[:, 13] = _smoothed_rate(
        table["comment"].to_numpy() * interactions,
        interactions,
        prior_mean=global_comment,
    )
    features[:, 14] = _smoothed_rate(
        table["share"].to_numpy() * interactions,
        interactions,
        prior_mean=global_share,
    )
    features[:, 15] = _smoothed_rate(
        table["dwell_pos"].to_numpy() * interactions,
        interactions,
        prior_mean=global_dwell_pos,
    )
    features[:, 16] = _smoothed_rate(
        table["weighted_positive"].to_numpy(),
        weight_sum,
        prior_mean=global_positive,
    )
    # 16(已用)~22 全日时间偏好：6 个 4 小时桶的曝光占比。
    hour_counts = (
        work.groupby(["user", "hour_bucket"], sort=False)
        .size()
        .unstack(fill_value=0)
        .reindex(index=pd.Index(user_values), columns=range(HOUR_BUCKETS), fill_value=0)
    )
    hour_share = hour_counts.to_numpy(dtype=np.float64)
    hour_share = hour_share / np.maximum(hour_share.sum(axis=1, keepdims=True), 1.0)
    features[:, 17:17 + HOUR_BUCKETS] = hour_share.astype(np.float32)
    # 23 周末偏好；24 之后的设备/社交特征当前数据没有列，保持 0。
    features[:, 23] = np.clip(table["weekend"].to_numpy(), 0.0, 1.0)
    return np.nan_to_num(features, nan=0.0, posinf=0.0, neginf=0.0)
