"""baseline_data — 推荐系统数据契约和特征构造工具集

这个脚本是整个训练管线的地基，所有训练脚本和数据集适配器都靠它对齐特征和列。
里面定义了与仓库内 Java 特征构造器做过契约对齐的 50 维粗排特征、500 维精排特征，以及常用的
数据预处理、切分、负采样工具。

可直接作为模块导入；smoke test 会生成带明确标记的合成数据，用于验证管线。
真实训练入口使用时间切分，并以 cutoff 前的数据拟合验证特征统计。负采样只接受已曝光
样本，避免把未知偏好的未曝光物料误标为负例。

维度契约固定为粗排 50、精排 500、embedding 128；切片顺序一旦改变必须同步 Java
parity 测试和 artifact schema 版本。函数尽量保持纯函数，输入列缺失或标签不一致时
显式抛错；调用方负责把失败传播到训练任务，不把部分输出当作可部署模型。
"""

from __future__ import annotations

import hashlib
import json
import math
import struct
from collections import deque
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Mapping, Sequence

import numpy as np
import pandas as pd


# --- 版本号、维度和顺序；跨语言一致性由 parity 测试守护 ---

ARTIFACT_SCHEMA_VERSION = "1.0"
SYNTHETIC_MANIFEST_SCHEMA_VERSION = "1.0"
COARSE_CONTRACT_VERSION = "coarse-v1"
FINE_CONTRACT_VERSION = "fine-v2"

# 多任务标签顺序，和模型输出塔顺序严格对应，加 share 一共 6 个
EVENT_LABELS = ("ctr", "like", "collect", "dwell", "comment", "share")

# 粗排 50 维特征名；改变顺序需要同步契约版本和 parity 测试
COARSE_FEATURE_NAMES = [
    "recall_score",
    "user_id_bucket",
    "user_activity_bucket",
    "log_exposure_count",
    "log_click_count",
    "log_like_count",
    "log_collect_count",
    "log_comment_count",
    "smoothed_ctr",
    "smoothed_like_rate",
    "smoothed_collect_rate",
    "smoothed_comment_rate",
    "engagement_rate",
    "note_id_bucket",
    "category_id_bucket",
    "author_level_bucket",
    "freshness_score",
    "user_category_ctr",
    "user_category_bucket",
    "image_count_bucket",
    "content_length_bucket",
    "hour_of_day",
    "is_weekend",
    "author_avg_ctr",
    "recent_cat_sim_0",
    "recent_cat_sim_1",
    "recent_cat_sim_2",
    "recent_cat_sim_3",
    "recent_cat_sim_4",
    "tag_match_0",
    "tag_match_1",
    "tag_match_2",
    "tag_match_3",
    "tag_match_4",
] + [f"cross_hash_{i}" for i in range(16)]
COARSE_DIM = len(COARSE_FEATURE_NAMES)  # 50
assert COARSE_DIM == 50, "粗排特征必须严格 50 维"

# 精排 500 维特征名，前 50 维直接复用粗排，后面分 6 组哈希特征
FINE_FEATURE_NAMES = list(COARSE_FEATURE_NAMES)
FINE_USER_PROFILE_SLICE = slice(COARSE_DIM, COARSE_DIM + 50)  # 50-99   用户画像
FINE_NOTE_CONTENT_SLICE = slice(
    FINE_USER_PROFILE_SLICE.stop, FINE_USER_PROFILE_SLICE.stop + 100
)  # 100-199 笔记内容
FINE_CROSS_SLICE = slice(
    FINE_NOTE_CONTENT_SLICE.stop, FINE_NOTE_CONTENT_SLICE.stop + 100
)  # 200-299 交叉
FINE_BEHAVIOR_SEQ_SLICE = slice(
    FINE_CROSS_SLICE.stop, FINE_CROSS_SLICE.stop + 100
)  # 300-399 行为序列
FINE_CONTEXT_SLICE = slice(
    FINE_BEHAVIOR_SEQ_SLICE.stop, FINE_BEHAVIOR_SEQ_SLICE.stop + 50
)  # 400-449 上下文
FINE_STAT_COMBO_SLICE = slice(
    FINE_CONTEXT_SLICE.stop, FINE_CONTEXT_SLICE.stop + 50
)  # 450-499 多窗口统计
# 显式生成每一段的名字，方便后面按组哈希
FINE_FEATURE_NAMES += [f"user_profile_{i}" for i in range(50)]
FINE_FEATURE_NAMES += [f"note_content_{i}" for i in range(100)]
FINE_FEATURE_NAMES += [f"cross_feature_{i}" for i in range(100)]
FINE_FEATURE_NAMES += [f"behavior_seq_{i}" for i in range(100)]
FINE_FEATURE_NAMES += [f"context_feature_{i}" for i in range(50)]
FINE_FEATURE_NAMES += [f"stat_combo_{i}" for i in range(50)]
FINE_DIM = len(FINE_FEATURE_NAMES)  # 500
assert FINE_DIM == 500, "精排特征必须严格 500 维"

EMBEDDING_DIM = 128  # embedding 维度统一 128，和 pgvector 对齐

# 规范交互列，所有数据集导入后必须对齐这些列
INTERACTION_COLUMNS = [
    "user_id",
    "note_id",
    "event_type",
    "timestamp",
    "position",
    "dwell_time",
    "category_id",
    "author_id",
    "device_id",
]

# 可选曝光级多热标签。旧数据仍只有 9 列；含这些列的数据必须保持“一曝光一行”，
# 精排训练优先读取多热标签，避免把 click+like 展开成互相矛盾的重复样本。
OPTIONAL_INTERACTION_LABEL_COLUMNS = [
    "label_ctr",
    "label_like",
    "label_collect",
    "label_dwell",
    "label_comment",
    "label_share",
]

# 可选请求标识。列表级指标（NDCG@K/Recall@K）必须在「同一次请求的曝光」内部排序；
# 用 (user_id, timestamp) 近似会把同一用户同一秒的多次请求混成一片，Qilin 里
# request_timestamp 实际是逐物品的交互时间、并不可靠，因此适配器能给出 request_idx
# 时必须把它带出来，作为唯一可靠的 slate 键。
OPTIONAL_REQUEST_COLUMN = "request_id"

# 物料/Embedding 列契约
ITEM_COLUMNS = [
    "source_platform",
    "item_id",
    "item_type",
    "title",
    "description",
    "category_l1",
    "category_l2",
    "category_l3",
    "author_id",
    "duration",
    "price_bucket",
    "media_path",
]

# 合法事件类型枚举，脏数据直接拒
SUPPORTED_EVENT_TYPES = {
    "view",
    "click",
    "like",
    "collect",
    "comment",
    "dwell",
    "listen",
    "implicit",
    "buy",
    "cart",
    "share",
}

# 广义互动正样本集合，供召回、负采样和 engagement 统计使用；CTR 只认 click/label_ctr。
POSITIVE_EVENT_TYPES = frozenset(
    {"click", "like", "collect", "comment", "share", "buy", "cart"}
)

# 保留旧的 FEATURE_NAMES 给老代码用，兼容旧接口
FEATURE_NAMES = [
    "user_id",
    "note_id",
    "position",
    "dwell_time",
    "user_event_count",
    "note_event_count",
]

# 事件权重，把不同行为折算成置信度，强交互权重高
EVENT_WEIGHTS = {
    "view": 0.05,
    "click": 0.40,
    "dwell": 0.55,
    "like": 1.00,
    "collect": 1.50,
    "comment": 1.70,
    "share": 2.0,
    "listen": 0.70,
    "implicit": 0.30,
    "buy": 2.00,
    "cart": 1.20,
}

# --- 常用阈值和分桶常数，集中放这里别散在代码里 ---

LOG1P_1000 = math.log1p(1000)  # 用来归一化对数曝光
LOG1P_100 = math.log1p(100)
LOG1P_50 = math.log1p(50)
LOG1P_20 = math.log1p(20)
LOG1P_10000 = math.log1p(10000)
BAYES_PRIOR_LIKE = 0.02  # 点赞/收藏/评论全局先验率，新笔记兜底用
BAYES_PRIOR_COLLECT = 0.01
BAYES_PRIOR_COMMENT = 0.005
FRESHNESS_DECAY_HOURS = 24 * 7  # coarse-v1 指数衰减尺度（保持现有模型公式）
FRESHNESS_HALF_LIFE_HOURS = FRESHNESS_DECAY_HOURS  # 旧导入名兼容
DEFAULT_RECALL_SCORE = 0.5
DEFAULT_CTR_PRIOR = 0.08
DEFAULT_HOUR_UTC = 12
DEFAULT_RECENT_CAT_SIM = 0.5  # 序列特征缺省值，居中
DEFAULT_TAG_MATCH = 0.0
DEFAULT_BUCKET_FILL = 0.5  # 缺物料侧信息的分桶特征默认 0.5
DWELL_POSITIVE_SECONDS = 15.0  # 停留多久算正样本
WATCH_RATIO_VIEW = 0.1  # KuaiRec/KuaiSAR watch_ratio 阈值
WATCH_RATIO_DWELL = 0.5
WATCH_RATIO_LIKE = 1.0
WATCH_RATIO_LIKE_KUAIRAND = 2.0
MAX_DWELL_SECONDS_KUAIREC = 600.0
MAX_DWELL_SECONDS_KUAIRAND = 1800.0
DEFAULT_NEG_RATIO = 10
DEFAULT_VAL_RATIO = 0.2
DEFAULT_SEED = 42


# --- 数据类 ---


@dataclass(frozen=True)
class BaselineArtifactContract:
    """集中记录产物路径，避免调用方重复拼接文件名。"""

    output_dir: Path
    metadata_path: Path
    interactions_path: Path
    feature_frame_path: Path
    labels_path: Path
    ranking_priors_path: Path
    retrieval_items_path: Path
    user_profiles_path: Path


@dataclass
class MetadataArgs:
    """write_metadata 的参数打包，调十几个位置参数容易传错，用 dataclass 扛着。"""

    output_dir: Path | str
    model_name: str
    version: str
    dataset_path: Path | str
    feature_names: Sequence[str]
    metrics: Mapping[str, float]
    artifact_files: Sequence[str]
    config: Mapping[str, object]
    artifacts: Mapping[str, str] | None = None
    dataset: Mapping[str, object] | None = None
    stats: Mapping[str, object] | None = None
    quality: Mapping[str, object] | None = None
    feature_contract_version: str | None = None


@dataclass(frozen=True)
class FeatureAggregationState:
    """在明确的历史窗口上拟合、随后复用于特征变换的聚合快照。

    训练入口只用时间切点之前的行填充该状态，再把验证行作为待变换数据；状态与待变换行
    分离可阻止验证标签泄漏进笔记、作者和用户-类目比率特征。字段是内存映射，不负责持久化。
    """

    user_stats: Mapping[str, Mapping[str, object]]
    note_stats: Mapping[str, Mapping[str, object]]
    author_exposure: Mapping[str, int]
    author_clicks: Mapping[str, int]
    user_category_exposure: Mapping[tuple[str, str], int]
    user_category_clicks: Mapping[tuple[str, str], int]
    global_ctr: float
    max_timestamp: float


# --- 基础工具函数 ---


def _stable_remainder(parts: Sequence[object], mod: int) -> int:
    """MD5(parts 以 "|" 拼接) 前 8 字节无符号大端整数对 mod 取余。"""
    key = "|".join(str(part) for part in parts).encode("utf-8")
    digest = hashlib.md5(key).digest()
    return struct.unpack(">Q", digest[:8])[0] % mod


def stable_hash(*args, mod: int = 2**31) -> float:
    """coarse-v1 的跨语言稳定哈希：MD5 前 8 字节按无符号大端整数取模。
    同一组文本输入永远返回同一个值，Java/Python 跨进程可复现。
    """
    return _stable_remainder(args, mod) / mod


def stable_bucket(value: str, buckets: int) -> int:
    """fine-v2 的稳定桶下标：整数取模而非 (hash/buckets)*buckets，避免浮点边界偏移。"""
    if buckets <= 0:
        raise ValueError("buckets 必须为正数")
    return _stable_remainder((value,), buckets)


def bayes_smooth(
    positive: int | float,
    total: int | float,
    prior_mean: float = 0.05,
    prior_count: int = 10,
) -> float:
    """贝叶斯平滑，新笔记 0 曝光的时候 CTR 不会直接是 0，永远有机会被排上来。
    prior_mean 是全局先验均值，prior_count 是先验强度，可解释为 prior_count 条虚拟样本。
    """
    total = max(float(total), 0.0)
    positive = max(float(positive), 0.0)
    return (positive + prior_mean * prior_count) / (total + prior_count)


def build_coarse_feature_values(
    feature_input: Mapping[str, object] | None = None,
) -> list[float]:
    """按 coarse-v1 契约从规范输入构造一条 50 维向量。

    这是和 Java ``CoarseFeatureBuilder`` 对应的纯函数。输入只包含原始计数、明确归一化的
    物料桶以及上下文；缺字段按版本化契约取默认值。离线聚合和在线数据读取各自负责把
    来源数据映射到这些字段，所有数学公式只在这里出现一次。
    """
    raw = dict(feature_input or {})

    def number(name: str, default: float = 0.0) -> float:
        """读取有限浮点数；缺失、类型错误和 NaN/Inf 均回退到契约默认值。

        该闭包只做标量规范化，不截断取值范围，具体业务边界由后续特征公式负责。
        """
        value = raw.get(name, default)
        try:
            parsed = float(value)
        except (TypeError, ValueError):
            return default
        return parsed if math.isfinite(parsed) else default

    def non_negative(name: str, default: float = 0.0) -> float:
        """读取计数型特征并把负值压到零。

        Args:
            name: 行内特征名。
            default: 缺失时的默认值。

        Returns:
            float: max(值, 0)；负计数（上游异常）不得进入比率公式制造负分。
        """
        return max(number(name, default), 0.0)

    def text(name: str) -> str:
        """把 ID/枚举字段稳定转换为文本；空值统一为空串以供稳定哈希使用。"""
        value = raw.get(name, "")
        return "" if value is None else str(value)

    def five_values(name: str, default: float) -> list[float]:
        """规范化长度固定为五的概率序列，并将每一项限制在 ``[0, 1]``。

        非序列、字符串、缺项和非法浮点数按位置补默认值，保证 coarse-v1 索引不漂移。
        """
        values = raw.get(name)
        values = (
            values
            if isinstance(values, Sequence) and not isinstance(values, (str, bytes))
            else []
        )
        result = []
        for index in range(5):
            try:
                value = (
                    float(values[index])
                    if index < len(values) and values[index] is not None
                    else default
                )
            except (TypeError, ValueError):
                value = default
            result.append(
                min(max(value, 0.0), 1.0) if math.isfinite(value) else default
            )
        return result

    uid = text("user_id")
    nid = text("note_id")
    category = text("category_id")
    exposure = non_negative("exposure_count")
    click = non_negative("click_count")
    like = non_negative("like_count")
    collect = non_negative("collect_count")
    comment = non_negative("comment_count")
    global_ctr = number("global_ctr_prior", DEFAULT_CTR_PRIOR)
    author_exposure = non_negative("author_exposure_count")
    author_click = non_negative("author_click_count")
    user_category_exposure = non_negative("user_category_exposure_count")
    user_category_click = non_negative("user_category_click_count")

    note_ctr = bayes_smooth(click, exposure, prior_mean=global_ctr)
    author_ctr = (
        bayes_smooth(author_click, author_exposure, prior_mean=global_ctr)
        if author_exposure > 0
        else global_ctr
    )
    try:
        hour = max(0, min(23, int(raw.get("hour_utc", DEFAULT_HOUR_UTC))))
    except (TypeError, ValueError):
        hour = DEFAULT_HOUR_UTC

    image_bucket = min(max(number("image_count_bucket", DEFAULT_BUCKET_FILL), 0.0), 1.0)
    content_bucket = min(
        max(number("content_length_bucket", DEFAULT_BUCKET_FILL), 0.0), 1.0
    )

    features = [
        number("recall_score", DEFAULT_RECALL_SCORE),
        stable_hash(uid, mod=1000),
        min(math.log1p(non_negative("user_activity_count")) / LOG1P_1000, 1.0),
        math.log1p(exposure) / LOG1P_1000,
        math.log1p(click) / LOG1P_100,
        math.log1p(like) / LOG1P_50,
        math.log1p(collect) / LOG1P_20,
        math.log1p(comment) / LOG1P_20,
        note_ctr,
        bayes_smooth(like, exposure, prior_mean=BAYES_PRIOR_LIKE),
        bayes_smooth(collect, exposure, prior_mean=BAYES_PRIOR_COLLECT),
        bayes_smooth(comment, exposure, prior_mean=BAYES_PRIOR_COMMENT),
        min((like + collect * 2.0 + comment * 3.0) / max(exposure, 1.0), 1.0),
        stable_hash(nid, mod=1000),
        stable_hash(category, mod=100),
        min(math.log1p(author_exposure) / LOG1P_10000, 1.0),
        math.exp(-non_negative("age_hours") / FRESHNESS_DECAY_HOURS),
        bayes_smooth(user_category_click, user_category_exposure, prior_mean=note_ctr),
        stable_hash(uid, category, mod=1000),
        image_bucket,
        content_bucket,
        hour / 23.0,
        1.0 if raw.get("weekend") is True else 0.0,
        author_ctr,
    ]
    features.extend(five_values("recent_category_similarities", DEFAULT_RECENT_CAT_SIM))
    features.extend(five_values("tag_matches", DEFAULT_TAG_MATCH))
    features.extend(
        stable_hash(uid, nid, category, index, mod=10000) for index in range(16)
    )
    if len(features) != COARSE_DIM:
        raise AssertionError(
            f"{COARSE_CONTRACT_VERSION} must produce {COARSE_DIM} features"
        )
    return features


# --- 交互数据校验 ---


def _fill_missing_columns(df: pd.DataFrame) -> pd.DataFrame:
    """缺的列补默认值，category/author/device 补空串，时间戳/位置/停留补合理缺省。"""
    defaults = {
        "category_id": "",
        "author_id": "",
        "device_id": "",
        "timestamp": 0,
        "position": 1,
        "dwell_time": 0.0,
    }
    out = df.copy()
    for col, default in defaults.items():
        if col not in out.columns:
            out[col] = default
    return out


def _coerce_column_types(df: pd.DataFrame) -> pd.DataFrame:
    """把数值列转数值、字符串列转干净字符串，脏数据 fillna 0 防止后面 NaN 爆炸。"""
    out = df.copy()
    for col in ("dwell_time", "timestamp", "position"):
        out[col] = pd.to_numeric(out[col], errors="coerce").fillna(0)
    for col in ("user_id", "note_id", "event_type"):
        out[col] = out[col].astype(str).str.strip().str.lower()
    for col in OPTIONAL_INTERACTION_LABEL_COLUMNS:
        if col in out.columns:
            out[col] = pd.to_numeric(out[col], errors="coerce").fillna(0)
    return out


def validate_interactions(
    interactions: pd.DataFrame, min_rows: int = 1
) -> pd.DataFrame:
    """校验交互数据格式，缺列补默认值、类型转对、非法事件类型直接抛错。
    校验通过后返回规范列顺序的 DataFrame；函数不修改原数据，非法值会明确报错。
    """
    df = _fill_missing_columns(interactions)

    if len(df) < min_rows:
        raise ValueError(f"数据只有 {len(df)} 行，至少需要 {min_rows} 行")

    missing_ids = df[["user_id", "note_id"]].isna()
    blank_ids = (
        df[["user_id", "note_id"]].astype(str).apply(lambda col: col.str.strip().eq(""))
    )
    if (missing_ids | blank_ids).any().any():
        raise ValueError("user_id 和 note_id 不能为空")

    df = _coerce_column_types(df)

    unknown_events = sorted(set(df["event_type"]) - SUPPORTED_EVENT_TYPES)
    if unknown_events:
        raise ValueError(f"不认识的事件类型: {unknown_events}")

    optional_labels = [
        col for col in OPTIONAL_INTERACTION_LABEL_COLUMNS if col in df.columns
    ]
    for col in optional_labels:
        invalid = ~df[col].isin([0, 1])
        if invalid.any():
            raise ValueError(
                f"{col} 只能是 0/1，发现非法值: {sorted(df.loc[invalid, col].unique())[:5]}"
            )
        df[col] = df[col].astype(np.float32)

    optional_columns: list[str] = []
    if OPTIONAL_REQUEST_COLUMN in df.columns:
        # 请求 ID 统一成字符串，避免整数/浮点混写让 groupby 把同一请求拆成两组。
        df[OPTIONAL_REQUEST_COLUMN] = df[OPTIONAL_REQUEST_COLUMN].astype(str)
        blank = df[OPTIONAL_REQUEST_COLUMN].str.strip().eq("")
        if blank.any():
            raise ValueError("request_id 存在空值；要么整列缺失，要么逐行给出请求标识")
        optional_columns.append(OPTIONAL_REQUEST_COLUMN)

    return df.loc[:, INTERACTION_COLUMNS + optional_columns + optional_labels]


def positive_mask(interactions: pd.DataFrame) -> np.ndarray:
    """返回与行对齐的布尔数组：True 表示该曝光包含明确正反馈。

    判定口径与召回训练一致：``event_type`` 命中 POSITIVE_EVENT_TYPES，或任一
    ``label_*`` 列为 1。`select_positive_interactions` 与本函数共用这份逻辑，
    避免「筛选正例」和「采样曝光负例」两处口径漂移。
    """
    # pandas 3 的 to_numpy() 返回只读视图，直接 |= 会抛「output array is read-only」，
    # 因此显式 copy 成可写布尔数组。
    mask = interactions["event_type"].isin(list(POSITIVE_EVENT_TYPES)).to_numpy(
        dtype=bool, copy=True
    )
    label_columns = [
        column
        for column in OPTIONAL_INTERACTION_LABEL_COLUMNS
        if column in interactions.columns
    ]
    if label_columns:
        mask |= interactions[label_columns].max(axis=1).to_numpy() > 0
    return mask


def select_positive_interactions(interactions: pd.DataFrame) -> pd.DataFrame:
    """筛选召回训练的明确正反馈；未点击曝光只保留为统计和负样本事实。"""
    data = validate_interactions(interactions, min_rows=1)
    return data.loc[positive_mask(data)].reset_index(drop=True)


def load_or_create_interactions(
    csv_path: Path | str, min_rows: int = 100, seed: int = DEFAULT_SEED
) -> pd.DataFrame:
    """读取交互 CSV；文件不存在时生成合成 smoke 数据并写入用途限制 manifest。
    训练脚本共用该入口以保持校验与合成数据语义一致。
    """
    path = Path(csv_path)
    if path.exists():
        return validate_interactions(pd.read_csv(path), min_rows=min_rows)

    path.parent.mkdir(parents=True, exist_ok=True)
    interactions = _create_synthetic_smoke_interactions(min_rows=min_rows, seed=seed)
    interactions.to_csv(path, index=False)
    _write_synthetic_manifest(path, interactions, seed)
    return interactions


# --- 数据集切分和负采样 ---


def time_based_split(
    df: pd.DataFrame,
    val_ratio: float = DEFAULT_VAL_RATIO,
    time_col: str = "timestamp",
) -> tuple[np.ndarray, np.ndarray]:
    """按严格时间边界切分训练验证集，保证 ``train_max < validation_min``。

    Args:
        df: 含时间列的交互 DataFrame，至少 2 行。
        val_ratio: 验证集比例，严格开区间 (0,1)。
        time_col: 时间列名，默认 "timestamp"。

    Returns:
        tuple[np.ndarray, np.ndarray]: (训练行索引, 验证行索引)，均升序排列；
        时间戳等于切点的行整体划入验证集。

    Raises:
        ValueError: 比例越界、行数不足、时间列缺失/非有限/非正、时间点唯一
            或切分产生空集合时抛出——真实训练不允许把无时间信息的行伪装成
            时间外推。

    Note:
        纯内存计算；stable 排序保证同时间戳行的相对顺序确定。
    """
    if not 0 < val_ratio < 1:
        raise ValueError("验证集比例必须在 0 到 1 之间")
    if time_col not in df.columns or len(df) < 2:
        raise ValueError("时间切分至少需要 2 行且必须包含 timestamp")
    timestamps = pd.to_numeric(df[time_col], errors="coerce").to_numpy(dtype=np.float64)
    if not np.isfinite(timestamps).all() or (timestamps <= 0).any():
        raise ValueError("真实训练 timestamp 必须是有限正数")
    if np.unique(timestamps).size < 2:
        raise ValueError("真实训练 timestamp 至少需要两个不同时间点")
    sorted_idx = np.argsort(timestamps, kind="stable")
    val_size = max(1, min(len(df) - 1, int(round(len(df) * val_ratio))))
    boundary = timestamps[sorted_idx[-val_size]]
    train_idx = np.sort(np.flatnonzero(timestamps < boundary))
    val_idx = np.sort(np.flatnonzero(timestamps >= boundary))
    if len(train_idx) == 0 or len(val_idx) == 0:
        raise ValueError("时间边界不能产生非空且严格分离的训练/验证集")
    return train_idx, val_idx


def negative_sample(
    df: pd.DataFrame, neg_ratio: int = DEFAULT_NEG_RATIO, seed: int = DEFAULT_SEED
) -> pd.DataFrame:
    """负采样只从明确的 view 曝光行中选择负例，未曝光物料不参与。
    正负比例 1:neg_ratio，热门笔记被采到当负样本的概率略高，模拟真实分布。
    """
    np.random.seed(seed)
    is_positive = df["event_type"].isin(list(POSITIVE_EVENT_TYPES))
    positives = df[is_positive].copy()
    if len(positives) == 0:
        return df  # 没正样本直接返回原数据

    candidate_negs = df[df["event_type"] == "view"].copy()
    if len(candidate_negs) == 0:
        return df

    # 热门笔记（曝光多）当负样本的概率更高一点，更像线上分布
    note_pop = candidate_negs["note_id"].value_counts(normalize=True)
    candidate_negs["pop_weight"] = (
        candidate_negs["note_id"].map(note_pop).fillna(1 / len(candidate_negs))
    )
    candidate_negs["pop_weight"] = (
        candidate_negs["pop_weight"] / candidate_negs["pop_weight"].sum()
    )

    n_neg = min(len(positives) * neg_ratio, len(candidate_negs))
    negs = candidate_negs.sample(
        n=n_neg,
        weights=candidate_negs["pop_weight"],
        random_state=seed,
        replace=False,
    )
    negs = negs.drop(columns=["pop_weight"], errors="ignore")

    result = pd.concat([positives, negs], ignore_index=True)
    return result.sample(frac=1, random_state=seed).reset_index(drop=True)


def deterministic_split(
    n_rows: int,
    val_ratio: float = DEFAULT_VAL_RATIO,
    seed: int = DEFAULT_SEED,
) -> tuple[np.ndarray, np.ndarray]:
    """哈希确定性切分，仅供缺少有效时间轴的 smoke test 使用。
    真实训练应使用 ``time_based_split`` 维护时间边界。
    """
    if n_rows <= 1:
        raise ValueError("行数太少没法切分")
    if not 0 < val_ratio < 1:
        raise ValueError("验证集比例必须在 0 到 1 之间")

    multiplier = 1_103_515_245  # 经典 LCG 乘数（0x41C64E6D），任意初始种子下周期完整
    increment = 12_345 + int(seed)  # 经典 LCG 增量（0x3039）+ 调用方种子错开不同调用
    keys = [
        ((idx + 1) * multiplier + increment) % 2_147_483_647 for idx in range(n_rows)
    ]
    order = np.array(sorted(range(n_rows), key=lambda i: (keys[i], i)), dtype=np.int64)
    val_size = max(1, min(n_rows - 1, int(round(n_rows * val_ratio))))
    val_idx = np.sort(order[:val_size])
    train_idx = np.sort(order[val_size:])
    return train_idx, val_idx


# --- 粗排特征构造（50 维）---


def _binary_event_label(
    data: pd.DataFrame,
    optional_column: str,
    fallback_event_types: Iterable[str],
) -> pd.Series:
    """返回二值曝光标签，优先读取可选的多热契约列。

    当列不存在时才按 ``event_type`` 回退；这样完整 Qilin impression 标签不会被兼容逻辑
    覆盖，也能让旧数据继续参与训练。
    """
    if optional_column in data.columns:
        return data[optional_column].astype(np.float32)
    return data["event_type"].isin(list(fallback_event_types)).astype(np.float32)


def _compute_entity_stats(data: pd.DataFrame) -> FeatureAggregationState:
    """只在传入的历史行上拟合用户、笔记、作者和用户-类目互动统计。

    所有计数均从规范 label/event 列派生，返回的 ``FeatureAggregationState`` 不包含原始行，
    因而可以安全复用于验证或线上候选变换。空输入由上游校验拦截。
    """
    click_mask = _binary_event_label(data, "label_ctr", ("click",))
    like_mask = _binary_event_label(data, "label_like", ("like",))
    collect_mask = _binary_event_label(data, "label_collect", ("collect",))
    comment_mask = _binary_event_label(data, "label_comment", ("comment",))
    share_mask = _binary_event_label(data, "label_share", ("share",))
    annotated = data.assign(
        _is_click=click_mask,
        _is_like=like_mask,
        _is_collect=collect_mask,
        _is_comment=comment_mask,
        _is_share=share_mask,
    )
    user_stats = (
        annotated.groupby("user_id")
        .agg(
            exposure_count=("note_id", "count"),
            click_count=("_is_click", "sum"),
            like_count=("_is_like", "sum"),
            collect_count=("_is_collect", "sum"),
            comment_count=("_is_comment", "sum"),
            share_count=("_is_share", "sum"),
        )
        .to_dict("index")
    )

    note_stats = (
        annotated.groupby("note_id")
        .agg(
            exposure_count=("user_id", "count"),
            click_count=("_is_click", "sum"),
            like_count=("_is_like", "sum"),
            collect_count=("_is_collect", "sum"),
            comment_count=("_is_comment", "sum"),
            share_count=("_is_share", "sum"),
            author_id=("author_id", "first"),
            category_id=("category_id", "first"),
        )
        .to_dict("index")
    )

    author_frame = annotated[annotated["author_id"].astype(str).str.len() > 0]
    author_stats = author_frame.groupby("author_id").agg(
        exposure_count=("note_id", "count"),
        click_count=("_is_click", "sum"),
    )
    author_exposure = {
        str(author_id): int(row["exposure_count"])
        for author_id, row in author_stats.iterrows()
    }
    author_clicks = {
        str(author_id): int(row["click_count"])
        for author_id, row in author_stats.iterrows()
    }

    # 提前按 user 分组存下用户在每个类目下的曝光/点击，后面 user_category_ctr 直接查
    user_cat_exposure: dict[tuple[str, str], int] = {}
    user_cat_clicks: dict[tuple[str, str], int] = {}
    for _, row in annotated.iterrows():
        uid = str(row["user_id"])
        cat = str(row.get("category_id", ""))
        key = (uid, cat)
        user_cat_exposure[key] = user_cat_exposure.get(key, 0) + 1
        if float(row["_is_click"]) >= 0.5:
            user_cat_clicks[key] = user_cat_clicks.get(key, 0) + 1

    global_ctr = float(click_mask.mean()) if len(data) > 0 else 0.0
    max_ts = float(data["timestamp"].max()) if len(data) > 0 else 0.0
    return FeatureAggregationState(
        user_stats=user_stats,
        note_stats=note_stats,
        author_exposure=author_exposure,
        author_clicks=author_clicks,
        user_category_exposure=user_cat_exposure,
        user_category_clicks=user_cat_clicks,
        global_ctr=global_ctr,
        max_timestamp=max_ts,
    )


def build_coarse_feature_frame(
    df: pd.DataFrame,
    stats_source: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """按 coarse-v1 顺序构造 50D DataFrame，可选使用独立的统计历史窗口。

    为了防止时间泄漏，训练入口应把切点前的行传给 ``stats_source``；省略时保留批处理兼容
    行为，使用当前输入拟合统计。函数只返回特征，不执行模型训练或写外部存储。
    """
    data = validate_interactions(df, min_rows=1)
    stats_data = (
        data
        if stats_source is None
        else validate_interactions(stats_source, min_rows=1)
    )
    state = _compute_entity_stats(stats_data)

    rows = []
    for _, row in data.iterrows():
        uid = str(row["user_id"])
        nid = str(row["note_id"])
        u_stat = state.user_stats.get(uid, {})
        n_stat = state.note_stats.get(nid, {})
        cat = str(n_stat.get("category_id", row.get("category_id", "")))
        author_id = str(n_stat.get("author_id", row.get("author_id", "")))

        timestamp = float(row["timestamp"])
        if timestamp > 0:
            dt = datetime.fromtimestamp(int(timestamp), tz=timezone.utc)
            hour_utc = dt.hour
            weekend = dt.weekday() >= 5
        else:
            hour_utc = DEFAULT_HOUR_UTC
            weekend = False

        author_exposure = state.author_exposure.get(author_id, 0)
        author_click = state.author_clicks.get(author_id, 0)
        user_category_key = (uid, cat)
        rows.append(
            build_coarse_feature_values(
                {
                    "user_id": uid,
                    "note_id": nid,
                    "category_id": cat,
                    "recall_score": DEFAULT_RECALL_SCORE,
                    "user_activity_count": u_stat.get("exposure_count", 0),
                    "exposure_count": n_stat.get("exposure_count", 0),
                    "click_count": n_stat.get("click_count", 0),
                    "like_count": n_stat.get("like_count", 0),
                    "collect_count": n_stat.get("collect_count", 0),
                    "comment_count": n_stat.get("comment_count", 0),
                    "global_ctr_prior": state.global_ctr,
                    "author_exposure_count": author_exposure,
                    "author_click_count": author_click,
                    "age_hours": max((state.max_timestamp - timestamp) / 3600.0, 0.0)
                    if state.max_timestamp > 0
                    else 0.0,
                    "user_category_exposure_count": state.user_category_exposure.get(
                        user_category_key, 0
                    ),
                    "user_category_click_count": state.user_category_clicks.get(
                        user_category_key, 0
                    ),
                    "image_count_bucket": DEFAULT_BUCKET_FILL,
                    "content_length_bucket": DEFAULT_BUCKET_FILL,
                    "hour_utc": hour_utc,
                    "weekend": weekend,
                    "recent_category_similarities": [DEFAULT_RECENT_CAT_SIM] * 5,
                    "tag_matches": [DEFAULT_TAG_MATCH] * 5,
                }
            )
        )

    return pd.DataFrame(
        rows, columns=COARSE_FEATURE_NAMES, index=data.index, dtype=np.float32
    )


# --- 精排特征构造（500 维）---

# fine-v2 的平滑强度、桶饱和计数与最近行为窗口；与 TS FineFeatureBuilder 常量一一对应。
FINE_BAYES_PRIOR_COUNT = 10.0
FINE_BUCKET_SATURATION = 3.0
FINE_RECENT_ACTION_LIMIT = 5


def _log_norm(value: object, cap: float) -> float:
    """log1p 压缩长尾并归一，截断到 [0,1]。"""
    number = max(_as_number(value), 0.0)
    return min(math.log1p(number) / math.log1p(cap), 1.0)


def _bayes_ratio(positive: object, total: object, prior: float) -> float:
    """贝叶斯平滑转化率，样本越少越贴近先验。"""
    pos = max(_as_number(positive), 0.0)
    den = max(_as_number(total), 0.0)
    return (pos + FINE_BAYES_PRIOR_COUNT * prior) / (den + FINE_BAYES_PRIOR_COUNT)


def _clamp01(value: float) -> float:
    return 0.0 if value < 0.0 else (1.0 if value > 1.0 else value)


def _counter_buckets(values: Sequence[str], buckets: int) -> list[float]:
    """每个值落入稳定哈希桶并计数，单桶封顶饱和后归一。"""
    counts = [0] * buckets
    for value in values:
        counts[stable_bucket(value, buckets)] += 1
    return [min(count, FINE_BUCKET_SATURATION) / FINE_BUCKET_SATURATION for count in counts]


def _one_hot(value: str, buckets: int) -> list[float]:
    """稳定哈希桶置 1，其余 0。"""
    out = [0.0] * buckets
    out[stable_bucket(value, buckets)] = 1.0
    return out


def _as_number(value: object) -> float:
    """容错转数值：None、脏字符串与非有限值统一归零。"""
    if value is None:
        return 0.0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if math.isfinite(number) else 0.0


def _as_text(value: object) -> str:
    return "" if value is None else str(value)


def _unique_strings(raw: object) -> list[str]:
    """标签列表去重（保序）并丢弃空串，与 TS distinctStrings 对齐。"""
    if raw is None:
        return []
    result: list[str] = []
    for item in raw:  # type: ignore[union-attr]
        text = _as_text(item)
        if text and text not in result:
            result.append(text)
    return result


def _sequence_strings(raw: object) -> list[str]:
    """行为序列保序保留重复，仅丢弃空串。"""
    if raw is None:
        return []
    return [text for text in (_as_text(item) for item in raw) if text]  # type: ignore[union-attr]


def build_fine_extension(snapshot: Mapping[str, object]) -> list[float]:
    """按 fine-v2 契约把在线/离线快照算成 450 维精排扩展（float32 精度）。

    参数 ``snapshot`` 与 ``feature-contracts/fine-v2.json`` 的 ``golden_cases`` 输入结构一致：
    用户统计、兴趣标签、类目统计、笔记属性与统计、作者统计、最近行为类目与 UTC 时间。
    缺失字段按契约中性值处理，返回长度 450、取值 [0,1] 的 float32 列表。
    """
    user = snapshot.get("user") or {}
    note = snapshot.get("note") or {}
    user_category = snapshot.get("user_category") or {}
    user_tags = _unique_strings(snapshot.get("user_tags"))
    note_tags = _unique_strings(note.get("tags"))  # type: ignore[union-attr]
    recent = _sequence_strings(snapshot.get("recent_categories"))
    timestamp = int(_as_number(snapshot.get("timestamp")))
    category = _as_text(note.get("category_id"))  # type: ignore[union-attr]
    author = _as_text(note.get("author_id"))  # type: ignore[union-attr]
    user_id = _as_text(snapshot.get("user_id"))
    note_id = _as_text(snapshot.get("note_id"))

    u_exposure = _as_number(user.get("exposure"))  # type: ignore[union-attr]
    u_click = _as_number(user.get("click"))  # type: ignore[union-attr]
    u_like = _as_number(user.get("like"))  # type: ignore[union-attr]
    u_collect = _as_number(user.get("collect"))  # type: ignore[union-attr]
    u_comment = _as_number(user.get("comment"))  # type: ignore[union-attr]
    u_activity = _as_number(user.get("activity_count"))  # type: ignore[union-attr]

    n_exposure = _as_number(note.get("exposure"))  # type: ignore[union-attr]
    n_click = _as_number(note.get("click"))  # type: ignore[union-attr]
    n_like = _as_number(note.get("like"))  # type: ignore[union-attr]
    n_collect = _as_number(note.get("collect"))  # type: ignore[union-attr]
    n_comment = _as_number(note.get("comment"))  # type: ignore[union-attr]
    n_content = _as_number(note.get("content_length"))  # type: ignore[union-attr]
    n_images = _as_number(note.get("image_count"))  # type: ignore[union-attr]
    n_age = _as_number(note.get("age_hours"))  # type: ignore[union-attr]
    n_author_exposure = _as_number(note.get("author_exposure"))  # type: ignore[union-attr]
    n_author_click = _as_number(note.get("author_click"))  # type: ignore[union-attr]

    uc_exposure = _as_number(user_category.get("exposure"))  # type: ignore[union-attr]
    uc_click = _as_number(user_category.get("click"))  # type: ignore[union-attr]

    out = [0.0] * (FINE_DIM - COARSE_DIM)

    u_ctr = _bayes_ratio(u_click, u_exposure, 0.08)
    u_like_rate = _bayes_ratio(u_like, u_exposure, 0.02)
    u_collect_rate = _bayes_ratio(u_collect, u_exposure, 0.01)
    u_comment_rate = _bayes_ratio(u_comment, u_exposure, 0.005)
    u_engagement = min(
        (u_like + 2.0 * u_collect + 3.0 * u_comment) / max(u_exposure, 1.0), 1.0
    )
    u_confidence = u_exposure / (u_exposure + 50.0)

    # A 用户画像 50 维：聚合统计 + 兴趣标签分布桶
    a = 0
    out[a + 0] = _log_norm(u_exposure, 1000.0)
    out[a + 1] = _log_norm(u_click, 100.0)
    out[a + 2] = _log_norm(u_like, 50.0)
    out[a + 3] = _log_norm(u_collect, 20.0)
    out[a + 4] = _log_norm(u_comment, 20.0)
    out[a + 5] = _log_norm(u_activity, 1000.0)
    out[a + 6] = u_ctr
    out[a + 7] = u_like_rate
    out[a + 8] = u_collect_rate
    out[a + 9] = u_comment_rate
    out[a + 10] = u_engagement
    out[a + 11] = u_confidence
    out[a + 12] = _clamp01(u_click / max(u_exposure, 1.0))
    out[a + 13] = _clamp01(u_like / max(u_click, 1.0))
    out[a + 14] = _clamp01(len(user_tags) / 10.0)
    out[a + 15] = 1.0 if u_exposure > 0.0 else 0.0
    out[a + 16] = 1.0 if u_like > 0.0 else 0.0
    out[a + 17] = _clamp01(u_collect / max(u_like, 1.0))
    out[a + 18 : a + 50] = _counter_buckets(user_tags, 32)

    # B 笔记内容 100 维：笔记属性/统计、作者统计、类目与标签身份桶
    b = 50
    n_ctr = _bayes_ratio(n_click, n_exposure, 0.08)
    n_like_rate = _bayes_ratio(n_like, n_exposure, 0.02)
    n_collect_rate = _bayes_ratio(n_collect, n_exposure, 0.01)
    n_comment_rate = _bayes_ratio(n_comment, n_exposure, 0.005)
    n_engagement = min(
        (n_like + 2.0 * n_collect + 3.0 * n_comment) / max(n_exposure, 1.0), 1.0
    )
    n_confidence = n_exposure / (n_exposure + 50.0)
    out[b + 0] = _log_norm(n_images, 10.0)
    out[b + 1] = _clamp01(n_images / 10.0)
    out[b + 2] = _clamp01(n_content / 2000.0)
    out[b + 3] = _log_norm(n_content, 2000.0)
    out[b + 4] = 1.0 if n_content > 0.0 else 0.0
    out[b + 5] = _clamp01(len(note_tags) / 10.0)
    out[b + 6] = _log_norm(n_exposure, 1000.0)
    out[b + 7] = _log_norm(n_click, 100.0)
    out[b + 8] = _log_norm(n_like, 50.0)
    out[b + 9] = _log_norm(n_collect, 20.0)
    out[b + 10] = _log_norm(n_comment, 20.0)
    out[b + 11] = n_ctr
    out[b + 12] = n_like_rate
    out[b + 13] = n_collect_rate
    out[b + 14] = n_comment_rate
    out[b + 15] = n_engagement
    out[b + 16] = n_confidence
    out[b + 17] = _clamp01(n_click / max(n_exposure, 1.0))
    out[b + 18] = math.exp(-max(n_age, 0.0) / 168.0)
    out[b + 19] = _clamp01(n_age / 720.0)
    out[b + 20] = _log_norm(n_author_exposure, 10000.0)
    out[b + 21] = n_author_exposure / (n_author_exposure + 50.0)
    out[b + 22] = _bayes_ratio(n_author_click, n_author_exposure, 0.08)
    out[b + 23] = 1.0 if n_author_exposure > 0.0 else 0.0
    out[b + 24] = 1.0 if n_images > 0.0 else 0.0
    out[b + 25] = 1.0 if note_tags else 0.0
    out[b + 26] = _clamp01(n_collect / max(n_like, 1.0))
    out[b + 27] = _clamp01(n_comment / max(n_collect, 1.0))
    out[b + 28] = 1.0 if n_exposure >= 100.0 else 0.0
    out[b + 29] = 1.0 if n_exposure >= 1000.0 else 0.0
    out[b + 30] = _clamp01(n_author_click / max(n_author_exposure, 1.0))
    out[b + 31] = 1.0 if author else 0.0
    out[b + 32] = 1.0 if category else 0.0
    out[b + 33] = math.exp(-max(n_age, 0.0) / 24.0)
    out[b + 34 : b + 50] = _one_hot(category, 16)
    out[b + 50 : b + 66] = _counter_buckets(note_tags, 16)
    out[b + 66 : b + 82] = _one_hot(author, 16)
    out[b + 82 : b + 100] = _counter_buckets(
        [category + "|" + tag for tag in note_tags], 18
    )

    # C 用户×笔记交叉 100 维：标签交集、类目亲和、类目CTR 与身份交叉桶
    c = 150
    user_tag_set = set(user_tags)
    shared = [tag for tag in note_tags if tag in user_tag_set]
    union = list(dict.fromkeys(user_tags + note_tags))
    uc_ctr_prior = _bayes_ratio(uc_click, uc_exposure, n_ctr)
    uc_ctr_user = _bayes_ratio(uc_click, uc_exposure, u_ctr)
    out[c + 0] = _clamp01(len(shared) / max(len(note_tags), 1))
    out[c + 1] = _clamp01(len(shared) / max(len(union), 1))
    out[c + 2] = 1.0 if shared else 0.0
    out[c + 3] = 1.0 if recent and category and recent[0] == category else 0.0
    out[c + 4] = 1.0 if category and category in recent else 0.0
    out[c + 5] = uc_ctr_prior
    out[c + 6] = _log_norm(uc_exposure, 100.0)
    out[c + 7] = uc_ctr_user
    out[c + 8] = _clamp01(0.5 + (uc_ctr_user - u_ctr) / 2.0)
    out[c + 9] = _clamp01(u_confidence * n_confidence)
    out[c + 10] = 1.0 if user_tags and note_tags else 0.0
    out[c + 11] = _clamp01(u_ctr - uc_ctr_user + 0.5)
    out[c + 12] = _clamp01(uc_ctr_user - u_ctr + 0.5)
    out[c + 13] = _clamp01(uc_exposure / (uc_exposure + 10.0))
    out[c + 14] = 1.0 if uc_exposure > 0.0 else 0.0
    out[c + 15] = _clamp01(uc_ctr_prior - u_ctr + 0.5)
    out[c + 16 : c + 32] = _counter_buckets(
        [user_id + "|" + tag for tag in note_tags], 16
    )
    out[c + 32 : c + 48] = _counter_buckets(
        [tag + "|" + category for tag in user_tags], 16
    )
    out[c + 48 : c + 64] = _one_hot(user_id + "|" + author, 16)
    out[c + 64 : c + 80] = _one_hot(user_id + "|" + category, 16)
    out[c + 80 : c + 100] = _counter_buckets(
        [cat + "|" + category for cat in recent], 20
    )

    # D 行为序列 100 维：槽位、分布、位置权重、类目命中、转移、位置交叉与衰减计数
    d = 250
    for k in range(5):
        out[d + k] = 1.0 if k < len(recent) else 0.0
    out[d + 5 : d + 35] = _counter_buckets(recent, 30)
    for k in range(5):
        if k >= len(recent):
            continue
        weight = _clamp01(1.0 - 0.2 * k)
        out[d + 35 + 4 * k + stable_bucket(recent[k], 4)] = weight
    for k in range(5):
        out[d + 55 + k] = 1.0 if k < len(recent) and recent[k] == category else 0.0
    out[d + 60 : d + 70] = _counter_buckets(
        [recent[k] + "|" + recent[k + 1] for k in range(len(recent) - 1)], 10
    )
    out[d + 70 : d + 85] = _counter_buckets(
        [str(k) + "|" + cat for k, cat in enumerate(recent)], 15
    )
    decayed = [0.0] * 15
    weight = 1.0
    for cat in recent:
        decayed[stable_bucket(cat, 15)] += weight
        weight *= 0.8
    out[d + 85 : d + 100] = [_clamp01(value) for value in decayed]

    # E 上下文 50 维：UTC 时间、时段指示、日内位置与时间×类目组合
    e = 350
    if timestamp > 0:
        moment = datetime.fromtimestamp(timestamp, tz=timezone.utc)
        hour, minute, second = moment.hour, moment.minute, moment.second
        weekday = moment.weekday()
    else:
        hour, minute, second, weekday = DEFAULT_HOUR_UTC, 0, 0, 0
    out[e + 0] = hour / 23.0
    out[e + 1] = 1.0 if weekday >= 5 else 0.0
    out[e + 2 : e + 9] = _one_hot(str(weekday), 7)
    out[e + 9 : e + 15] = _one_hot(str(hour // 4), 6)
    out[e + 15] = 1.0 if hour < 6 or hour >= 22 else 0.0
    out[e + 16] = 1.0 if 9 <= hour < 18 else 0.0
    out[e + 17] = _log_norm(hour, 24.0)
    out[e + 18] = _log_norm(weekday, 7.0)
    out[e + 19] = _clamp01((hour * 3600 + minute * 60 + second) / 86400.0)
    out[e + 20] = 1.0 if timestamp > 0 else 0.0
    out[e + 21 : e + 37] = _one_hot("h" + str(hour) + "|c" + category, 16)
    out[e + 37 : e + 50] = _counter_buckets(
        ["w" + str(weekday) + "|h" + str(hour)], 13
    )

    # F 统计组合 50 维：用户与笔记统计的相对关系与统计桶组合
    f = 400
    f_user_ctr = _bayes_ratio(u_click, u_exposure, 0.08)
    f_note_ctr = _bayes_ratio(n_click, n_exposure, 0.08)
    f_user_like = _bayes_ratio(u_like, u_exposure, 0.02)
    f_note_like = _bayes_ratio(n_like, n_exposure, 0.02)
    f_user_collect = _bayes_ratio(u_collect, u_exposure, 0.01)
    f_note_collect = _bayes_ratio(n_collect, n_exposure, 0.01)
    f_user_comment = _bayes_ratio(u_comment, u_exposure, 0.005)
    f_note_comment = _bayes_ratio(n_comment, n_exposure, 0.005)
    out[f + 0] = _log_norm(u_exposure, 1000.0)
    out[f + 1] = _log_norm(n_exposure, 1000.0)
    out[f + 2] = _log_norm(u_exposure + n_exposure, 2000.0)
    out[f + 3] = f_user_ctr
    out[f + 4] = f_note_ctr
    out[f + 5] = _clamp01(0.5 + (f_note_ctr - f_user_ctr) / 2.0)
    out[f + 6] = f_user_like
    out[f + 7] = f_note_like
    out[f + 8] = _clamp01(0.5 + (f_note_like - f_user_like) / 2.0)
    out[f + 9] = f_user_collect
    out[f + 10] = f_note_collect
    out[f + 11] = _clamp01(0.5 + (f_note_collect - f_user_collect) / 2.0)
    out[f + 12] = f_user_comment
    out[f + 13] = f_note_comment
    out[f + 14] = _clamp01(0.5 + (f_note_comment - f_user_comment) / 2.0)
    out[f + 15] = u_engagement
    out[f + 16] = n_engagement
    out[f + 17] = _clamp01(0.5 + (n_engagement - u_engagement) / 2.0)
    out[f + 18] = u_confidence
    out[f + 19] = n_confidence
    out[f + 20] = _clamp01(u_confidence * n_confidence)
    out[f + 21] = 1.0 if u_exposure > 0.0 and n_exposure > 0.0 else 0.0
    out[f + 22] = 1.0 if u_exposure > 0.0 else 0.0
    out[f + 23] = 1.0 if n_exposure > 0.0 else 0.0
    out[f + 24] = _clamp01((u_exposure + 1.0) / (n_exposure + 1.0) / 100.0)
    stat_keys = [
        "ue" + str(int(_log_norm(u_exposure, 1000.0) * 5.0)),
        "ne" + str(int(_log_norm(n_exposure, 1000.0) * 5.0)),
        "uc" + str(int(f_user_ctr * 5.0)),
        "nc" + str(int(f_note_ctr * 5.0)),
    ]
    out[f + 25 : f + 50] = _counter_buckets(stat_keys, 25)

    # 统一按 float32 精度输出，和在线 Float32Array 写入语义一致。
    return [float(np.float32(_clamp01(value))) for value in out]


def _build_fine_extension_frame(
    data: pd.DataFrame, state: FeatureAggregationState
) -> pd.DataFrame:
    """按事件时间逐行装配 fine-v2 快照并计算 450 维扩展。

    最近行为类目按时间顺序在线累积，当前行只看到更早的行为（不泄漏自身标签）；
    其余用户/笔记/作者统计与 ``coarse-v1`` 同源，来自调用方传入的历史窗口 ``state``。
    规范交互列没有标签、正文与图片字段，这些维度回落契约中性值（训练侧已知偏差）。
    """
    recent_by_user: dict[str, deque[str]] = {}
    rows: list[list[float]] = []
    order = data.sort_values("timestamp", kind="stable").index
    for index in order:
        row = data.loc[index]
        user_id = str(row["user_id"])
        note_id = str(row["note_id"])
        user_stat = state.user_stats.get(user_id, {})
        note_stat = state.note_stats.get(note_id, {})
        category = str(note_stat.get("category_id", row.get("category_id", "")))
        author = str(note_stat.get("author_id", row.get("author_id", "")))
        timestamp = float(row["timestamp"])
        recent = recent_by_user.setdefault(
            user_id, deque(maxlen=FINE_RECENT_ACTION_LIMIT)
        )
        snapshot = {
            "user_id": user_id,
            "note_id": note_id,
            "timestamp": int(timestamp),
            "user": {
                "exposure": user_stat.get("exposure_count", 0),
                "click": user_stat.get("click_count", 0),
                "like": user_stat.get("like_count", 0),
                "collect": user_stat.get("collect_count", 0),
                "comment": user_stat.get("comment_count", 0),
                "activity_count": user_stat.get("exposure_count", 0),
            },
            "user_tags": [],
            "user_category": {
                "exposure": state.user_category_exposure.get(
                    (user_id, category), 0
                ),
                "click": state.user_category_clicks.get((user_id, category), 0),
            },
            "note": {
                "category_id": category,
                "author_id": author,
                "content_length": 0,
                "image_count": 0,
                "age_hours": max((state.max_timestamp - timestamp) / 3600.0, 0.0)
                if state.max_timestamp > 0
                else 0.0,
                "exposure": note_stat.get("exposure_count", 0),
                "click": note_stat.get("click_count", 0),
                "like": note_stat.get("like_count", 0),
                "collect": note_stat.get("collect_count", 0),
                "comment": note_stat.get("comment_count", 0),
                "author_exposure": state.author_exposure.get(author, 0) if author else 0,
                "author_click": state.author_clicks.get(author, 0) if author else 0,
                "tags": [],
            },
            "recent_categories": list(recent),
        }
        rows.append(build_fine_extension(snapshot))
        # 空类目不入序列，与后端只记录有效类目的口径一致。
        if category:
            recent.appendleft(category)
    return pd.DataFrame(
        rows,
        index=order,
        columns=FINE_FEATURE_NAMES[COARSE_DIM:],
        dtype=np.float32,
    )


def build_fine_feature_frame(
    df: pd.DataFrame,
    stats_source: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """构造 fine-v2 的 500 维精排特征。

    前 50 维是 ``coarse-v1`` 粗排统计，后 450 维按契约计算用户画像、笔记内容、交叉、
    行为序列、上下文与统计组合。``stats_source`` 应传时间切点之前的历史行，避免验证标签
    泄漏进聚合统计；省略时沿用批处理行为。
    """
    data = validate_interactions(df, min_rows=1)
    stats_data = (
        data
        if stats_source is None
        else validate_interactions(stats_source, min_rows=1)
    )
    state = _compute_entity_stats(stats_data)
    coarse_feats = build_coarse_feature_frame(data, stats_source=stats_source)
    extension = _build_fine_extension_frame(data, state)
    fine_feats = pd.concat([coarse_feats, extension.loc[data.index]], axis=1)
    return fine_feats.loc[:, FINE_FEATURE_NAMES].astype(np.float32)


# --- 旧接口兼容 ---


def build_feature_frame(
    interactions: pd.DataFrame,
) -> tuple[pd.DataFrame, pd.DataFrame, list[str]]:
    """保留旧接口兼容老代码，内部直接调 build_coarse_feature_frame。
    返回 (特征, 标签, 特征名) 三元组，和老接口返回格式一致，老代码不用改。
    """
    data = validate_interactions(interactions, min_rows=1)
    old_features = pd.DataFrame(index=data.index, dtype=np.float32)
    old_features["user_id"] = (
        data["user_id"].astype("category").cat.codes.astype(np.float32)
    )
    old_features["note_id"] = (
        data["note_id"].astype("category").cat.codes.astype(np.float32)
    )
    old_features["position"] = data["position"].astype(np.float32)
    old_features["dwell_time"] = data["dwell_time"].astype(np.float32)
    old_features["user_event_count"] = (
        data.groupby("user_id")["note_id"].transform("count").astype(np.float32)
    )
    old_features["note_event_count"] = (
        data.groupby("note_id")["user_id"].transform("count").astype(np.float32)
    )

    event_type = data["event_type"]
    labels = pd.DataFrame(
        {
            "ctr": (event_type == "click").astype(np.float32),
            "like": (event_type == "like").astype(np.float32),
            "collect": (event_type == "collect").astype(np.float32),
            "dwell": (
                (event_type == "dwell") | (data["dwell_time"] >= DWELL_POSITIVE_SECONDS)
            ).astype(np.float32),
            "comment": (event_type == "comment").astype(np.float32),
            "share": (event_type == "share").astype(np.float32),
        },
        columns=list(EVENT_LABELS),
    )
    for label_name, column_name in zip(
        EVENT_LABELS, OPTIONAL_INTERACTION_LABEL_COLUMNS
    ):
        if column_name in data.columns:
            labels[label_name] = data[column_name].astype(np.float32)

    return old_features, labels, list(FEATURE_NAMES)


# --- 元数据写出 ---


def write_metadata(args: MetadataArgs | None = None, **kwargs) -> Path:
    """写元数据 JSON，记录模型版本、指标、特征名这些信息，serving 加载模型的时候要用。
    所有训练脚本跑完都必须调这个写元数据，不然后面不知道模型怎么来的。
    支持直接传 MetadataArgs，也兼容老的关键字传参，老调用点不用一次性全改。
    """
    if args is None:
        args = MetadataArgs(**kwargs)  # type: ignore[arg-type]
    else:
        # 如果同时传了 args 和 kwargs，kwargs 覆盖 args 里的字段
        if kwargs:
            merged = {**asdict(args), **kwargs}
            args = MetadataArgs(**merged)

    out = Path(args.output_dir)
    out.mkdir(parents=True, exist_ok=True)
    metadata = {
        "artifact_schema_version": ARTIFACT_SCHEMA_VERSION,
        "model_name": args.model_name,
        "version": args.version,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "dataset_path": str(Path(args.dataset_path)),
        "feature_names": list(args.feature_names),
        "label_names": list(EVENT_LABELS),
        "metrics": dict(args.metrics),
        "artifact_files": list(args.artifact_files),
        "artifacts": dict(args.artifacts or {}),
        "dataset": dict(args.dataset or {}),
        "stats": dict(args.stats or {}),
        "quality": dict(args.quality or {}),
        "config": dict(args.config),
    }
    if args.feature_contract_version is not None:
        metadata["feature_contract_version"] = args.feature_contract_version
    metadata_path = out / "artifact_metadata.json"
    metadata_path.write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return metadata_path


# --- 基线工件生成 ---


def build_baseline_artifacts(
    interactions: pd.DataFrame,
    output_dir: Path | str,
    dataset_id: str,
    version: str,
    synthetic: bool = False,
) -> BaselineArtifactContract:
    """生成全套 baseline 工件：交互表、旧版 6 维特征、多任务标签、排序先验、召回物品表、用户画像。
    训练模型之前可以先跑这个生成基线数据，方便对比效果。
    """
    out = Path(output_dir)
    out.mkdir(parents=True, exist_ok=True)
    data = validate_interactions(interactions, min_rows=1)

    old_features, labels, feature_names = build_feature_frame(data)

    interactions_path = out / "interactions.csv"
    feature_frame_path = out / "feature_frame.csv"
    labels_path = out / "labels.csv"
    ranking_priors_path = out / "ranking_priors.csv"
    retrieval_items_path = out / "retrieval_items.csv"
    user_profiles_path = out / "user_profiles.csv"

    data.to_csv(interactions_path, index=False)
    old_features.to_csv(feature_frame_path, index=False)
    labels.to_csv(labels_path, index=False)

    ranking_priors = _build_ranking_priors(data)
    retrieval_items = _build_retrieval_items(ranking_priors)
    user_profiles = _build_user_profiles(data)
    ranking_priors.to_csv(ranking_priors_path, index=False)
    retrieval_items.to_csv(retrieval_items_path, index=False)
    user_profiles.to_csv(user_profiles_path, index=False)

    artifacts = {
        "interactions": interactions_path.name,
        "feature_frame": feature_frame_path.name,
        "labels": labels_path.name,
        "ranking_priors": ranking_priors_path.name,
        "retrieval_items": retrieval_items_path.name,
        "user_profiles": user_profiles_path.name,
    }
    stats = {
        "num_interactions": int(len(data)),
        "num_users": int(data["user_id"].nunique()),
        "num_items": int(data["note_id"].nunique()),
        "positive_interactions": int(
            labels[["ctr", "like", "collect", "comment", "share"]].max(axis=1).sum()
        ),
        "timestamp_min": int(data["timestamp"].min()),
        "timestamp_max": int(data["timestamp"].max()),
        "output_sha256": {
            name: _sha256_file(out / rel) for name, rel in artifacts.items()
        },
    }
    quality = {
        "synthetic": bool(synthetic),
        "synthetic_smoke_only": bool(synthetic),
        "warnings": ["合成 smoke 数据仅用于管线验证，不得用于报告模型效果"]
        if synthetic
        else [],
    }

    metadata_path = write_metadata(
        MetadataArgs(
            output_dir=out,
            model_name="baseline_recommender_artifacts",
            version=version,
            dataset_path=interactions_path,
            feature_names=feature_names,
            metrics=_baseline_metrics(labels, ranking_priors),
            artifact_files=list(artifacts.values()),
            artifacts=artifacts,
            dataset={"dataset_id": dataset_id},
            stats=stats,
            quality=quality,
            config={
                "artifact_type": "ranking_retrieval_baseline",
                "event_weights": EVENT_WEIGHTS,
            },
        )
    )

    return BaselineArtifactContract(
        output_dir=out,
        metadata_path=metadata_path,
        interactions_path=interactions_path,
        feature_frame_path=feature_frame_path,
        labels_path=labels_path,
        ranking_priors_path=ranking_priors_path,
        retrieval_items_path=retrieval_items_path,
        user_profiles_path=user_profiles_path,
    )


# --- 内部辅助 ---


def _create_synthetic_smoke_interactions(min_rows: int, seed: int) -> pd.DataFrame:
    """生成确定性合成数据，仅供 smoke test，不属于真实训练数据。
    事件类型循环生成覆盖各种行为，保证所有代码路径都能跑到。
    """
    row_count = max(1, int(min_rows))
    user_count = max(3, min(25, row_count // 4 or 3))
    item_count = max(5, min(60, row_count // 2 or 5))
    event_cycle = [
        "view",
        "click",
        "view",
        "like",
        "view",
        "collect",
        "dwell",
        "comment",
        "view",
        "share",
    ]
    categories = [1, 2, 3, 4, 5]
    rows = []
    for idx in range(row_count):
        user_id = 1 + ((idx + seed) % user_count)
        note_id = 1000 + ((idx * 7 + seed * 3) % item_count)
        # 必须逐行轮转事件类型：早先写成 (idx*5+seed)%len 时，5 与 10 不互质，
        # 只会命中两种事件，smoke 数据里一半训练路径（多目标、IPS）等于没被覆盖。
        event_type = event_cycle[(idx + seed) % len(event_cycle)]
        dwell_time = float(
            ((idx * 13 + seed) % 90)
            + (
                12
                if event_type in {"click", "like", "collect", "comment", "share"}
                else 0
            )
        )
        rows.append(
            {
                "user_id": user_id,
                "note_id": note_id,
                "event_type": event_type,
                "timestamp": 1_720_252_800 + idx * 60,
                "position": 1 + (idx % 20),
                "dwell_time": dwell_time,
                "category_id": categories[note_id % len(categories)],
                "author_id": 10000 + (note_id % 10),
                "device_id": "android" if idx % 2 == 0 else "ios",
            }
        )
    return pd.DataFrame(rows, columns=INTERACTION_COLUMNS)


def _write_synthetic_manifest(
    path: Path, interactions: pd.DataFrame, seed: int
) -> None:
    """给合成数据写 manifest，明确标记是 smoke 数据，防止有人拿它训模型报指标。
    之前有人拿 smoke 数据训出来 AUC 0.99 就上线，结果崩了，血的教训。
    """
    manifest = {
        "manifest_schema_version": SYNTHETIC_MANIFEST_SCHEMA_VERSION,
        "dataset": {"dataset_id": "synthetic_smoke", "variant": "deterministic-v1"},
        "quality": {
            "synthetic": True,
            "synthetic_smoke_only": True,
            "warnings": ["合成测试数据仅用于管线验证，不得用于报告模型效果"],
        },
        "stats": {
            "num_interactions": int(len(interactions)),
            "num_users": int(interactions["user_id"].nunique()),
            "num_items": int(interactions["note_id"].nunique()),
        },
        "generator": {"name": "_create_synthetic_smoke_interactions", "seed": seed},
    }
    path.with_suffix(".manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _build_ranking_priors(interactions: pd.DataFrame) -> pd.DataFrame:
    """构造每个笔记的启发式排序先验，包括点击率、互动率与热度。

    该表用于数据管线自检和规则基线，不是离线模型效果证明。点击优先读取曝光级
    ``label_ctr``，旧事件日志只把明确的 ``click`` 行计为点击。
    """
    rows = []
    annotated = interactions.assign(
        _is_click=_binary_event_label(interactions, "label_ctr", ("click",)),
        _is_like=_binary_event_label(interactions, "label_like", ("like",)),
        _is_collect=_binary_event_label(interactions, "label_collect", ("collect",)),
        _is_comment=_binary_event_label(interactions, "label_comment", ("comment",)),
        _is_dwell=_binary_event_label(interactions, "label_dwell", ("dwell",)),
    )
    global_ctr = float(annotated["_is_click"].mean())
    for note_id, group in annotated.groupby("note_id", sort=True):
        event_type = group["event_type"]
        total = float(len(group))
        click_count = float(group["_is_click"].sum())
        like_count = float(group["_is_like"].sum())
        collect_count = float(group["_is_collect"].sum())
        comment_count = float(group["_is_comment"].sum())
        dwell_positive = float(
            (
                (group["_is_dwell"] >= 0.5)
                | (group["dwell_time"] >= DWELL_POSITIVE_SECONDS)
            ).sum()
        )
        weighted_events = sum(EVENT_WEIGHTS.get(e, 0.0) for e in event_type)

        ctr = bayes_smooth(click_count, total, prior_mean=global_ctr)
        engagement_rate = (like_count + collect_count + comment_count) / max(total, 1)
        dwell_score = min(float(group["dwell_time"].mean()) / 120.0, 1.0)
        popularity = math.log1p(weighted_events)
        final_score = (
            0.35 * popularity
            + 0.25 * ctr
            + 0.2 * engagement_rate
            + 0.1 * dwell_score
            + 0.1 * math.log1p(group["user_id"].nunique())
        )

        rows.append(
            {
                "note_id": note_id,
                "exposure_count": int(total),
                "click_count": int(click_count),
                "like_count": int(like_count),
                "collect_count": int(collect_count),
                "comment_count": int(comment_count),
                "dwell_positive_count": int(dwell_positive),
                "unique_users": int(group["user_id"].nunique()),
                "avg_dwell_time": round(float(group["dwell_time"].mean()), 6),
                "ctr": round(ctr, 8),
                "engagement_rate": round(engagement_rate, 8),
                "popularity": round(popularity, 8),
                "final_score": round(final_score, 8),
            }
        )
    return (
        pd.DataFrame(rows)
        .sort_values(["final_score", "note_id"], ascending=[False, True])
        .reset_index(drop=True)
    )


def _build_retrieval_items(ranking_priors: pd.DataFrame) -> pd.DataFrame:
    """生成 4 维规则基线向量，用于验证召回数据接口。

    这些值不是学习得到的语义 embedding，不应与双塔或内容向量效果比较。
    """
    if ranking_priors.empty:
        return pd.DataFrame(
            columns=[
                "note_id",
                "retrieval_score",
                "embedding_0",
                "embedding_1",
                "embedding_2",
                "embedding_3",
            ]
        )
    max_score = float(ranking_priors["final_score"].max()) or 1.0
    max_exposures = float(ranking_priors["exposure_count"].max()) or 1.0
    note_ids = ranking_priors["note_id"].astype(str)
    encoded_ids = note_ids.astype("category").cat.codes.astype(float)
    max_encoded = float(encoded_ids.max()) or 1.0

    rows = []
    for idx, row in ranking_priors.reset_index(drop=True).iterrows():
        rows.append(
            {
                "note_id": row["note_id"],
                "retrieval_score": round(float(row["final_score"]) / max_score, 8),
                "embedding_0": round(float(encoded_ids.iloc[idx]) / max_encoded, 8),
                "embedding_1": round(float(row["exposure_count"]) / max_exposures, 8),
                "embedding_2": round(float(row["ctr"]), 8),
                "embedding_3": round(float(row["engagement_rate"]), 8),
            }
        )
    return pd.DataFrame(rows)


def _build_user_profiles(interactions: pd.DataFrame) -> pd.DataFrame:
    """生成用户画像统计：交互数、正样本率、平均停留，给用户侧特征用。"""
    rows = []
    for user_id, group in interactions.groupby("user_id", sort=True):
        event_type = group["event_type"]
        total = float(len(group))
        positives = float(event_type.isin(list(POSITIVE_EVENT_TYPES)).sum())
        rows.append(
            {
                "user_id": user_id,
                "event_count": int(total),
                "unique_notes": int(group["note_id"].nunique()),
                "positive_rate": round(positives / max(total, 1), 8),
                "avg_dwell_time": round(float(group["dwell_time"].mean()), 6),
            }
        )
    return pd.DataFrame(rows)


def _baseline_metrics(
    labels: pd.DataFrame, ranking_priors: pd.DataFrame
) -> dict[str, float]:
    """计算写入元数据的基线自检指标。

    Args:
        labels: 六目标标签 DataFrame，用于统计各目标的正例率。
        ranking_priors: 排序先验表，用于统计候选规模与最高基线分。

    Returns:
        dict: 各目标正例率（8 位舍入）、候选物品数与最高 final_score；
        空表时 max_baseline_score 记 0.0。

    Note:
        这些指标仅用于制品自检与溯源，不是正式效果评估口径。
    """
    metrics = {
        f"label_rate_{name}": round(float(labels[name].mean()), 8)
        for name in EVENT_LABELS
    }
    metrics["num_ranked_items"] = float(len(ranking_priors))
    metrics["max_baseline_score"] = (
        round(float(ranking_priors["final_score"].max()), 8)
        if not ranking_priors.empty
        else 0.0
    )
    return metrics


def _sha256_file(path: Path) -> str:
    """算文件 SHA256，元数据里记指纹方便校验文件完整性。"""
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()
