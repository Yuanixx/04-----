"""位置偏差估计与逆倾向（IPS）加权。

为什么需要它：曝光级数据集里同一个物品出现在第 1 位和第 10 位，被点击的概率天然不同。
直接拿这样的日志训练排序模型，模型会学到「位置越靠前越该点」，把展示策略的偏差当成
用户偏好。工业界常用的纠正办法是先估计「某个位置被检视的概率」（propensity），再用
``1 / propensity`` 给样本加权，让高位和低位的曝光在损失里贡献可比。

本模块只做纯计算，不依赖 torch，也不读写文件，便于在 CPU 冒烟、单元测试和真实训练
脚本之间共用同一套口径。

识别假设（必须写在证据里，不能当成因果结论）：同一物品在随机化曝光下与被检视概率
独立，因此 ``ctr(position) / ctr(best)`` 可作为 ``P(examined|position)`` 的相对估计。
Qilin 的排序结果不是完全随机，估计只能减轻偏差，不能消除未观测混淆。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

# 位置分桶上限：真实推荐的深位曝光很少，超过 10 位统一并入同一桶，
# 避免长尾位置各自只有几十次曝光、点击率方差把权重推到极端。
DEFAULT_MAX_POSITION = 10
# Beta 平滑的先验强度：把每个位置往全局点击率拉，避免 0 点击位置除零。
# 取值偏小是有意的：Qilin 这类曝光级数据单个位置动辄上万次曝光，先验太强会把
# 真实的位置差异也一起抹平（深位权重被抬高，等于没纠偏）。
DEFAULT_PRIOR_STRENGTH = 20.0
# propensity 下限：小于它说明该位置几乎没人看，权重会爆炸，按这个下限截断。
DEFAULT_PROPENSITY_FLOOR = 0.05
# 单条样本权重上限：IPS 权重方差很大，截断是高偏差换低方差的工程折中。
DEFAULT_MAX_WEIGHT = 10.0

CLICK_LABEL_COLUMN = "label_ctr"


@dataclass(frozen=True)
class PropensityModel:
    """位置检视概率模型，附带估计时用到的充分统计量。

    Attributes:
        propensities: 位置桶 -> 相对检视概率（最高位置为 1.0）。
        impressions: 位置桶 -> 曝光数。
        clicks: 位置桶 -> 点击数。
        global_ctr: 全体曝光点击率，作为平滑先验与报告口径。
        max_position: 位置分桶上限。
        floor: propensity 下限。
    """

    propensities: dict[int, float]
    impressions: dict[int, int]
    clicks: dict[int, int]
    global_ctr: float
    max_position: int
    floor: float
    warnings: list[str] = field(default_factory=list)

    def propensity_for(self, position: float) -> float:
        """返回单个位置（原始值）对应的检视概率。"""
        bucket = bucket_position(position, self.max_position)
        return self.propensities.get(bucket, self.floor)

    def weight_for(self, position: float, max_weight: float = DEFAULT_MAX_WEIGHT) -> float:
        """返回单个位置对应的截断逆倾向权重。"""
        propensity = max(self.propensity_for(position), self.floor)
        return min(1.0 / propensity, max_weight)

    def to_report(self) -> dict[str, object]:
        """整理成可写入训练产物的审计块。"""
        return {
            "method": "position_ctr_ratio",
            "max_position": self.max_position,
            "floor": self.floor,
            "global_ctr": round(self.global_ctr, 6),
            "positions": {
                str(bucket): {
                    "impressions": self.impressions.get(bucket, 0),
                    "clicks": self.clicks.get(bucket, 0),
                    "ctr": round(
                        self.clicks.get(bucket, 0) / self.impressions[bucket], 6
                    )
                    if self.impressions.get(bucket)
                    else 0.0,
                    "propensity": round(propensity, 6),
                }
                for bucket, propensity in sorted(self.propensities.items())
            },
            "warnings": list(self.warnings),
        }


def bucket_position(position: float, max_position: int = DEFAULT_MAX_POSITION) -> int:
    """把原始排名压到 ``[1, max_position]`` 的位置桶。

    非有限值、0 和负数（脏数据或缺失）统一视为第 1 位并在模型报告里计数；这样处理是
    因为「没有位置信息的曝光」更可能来自首页顶部，按最保守的权重 1 处理，而不是当成
    深位曝光放大 10 倍。
    """
    try:
        value = float(position)
    except (TypeError, ValueError):
        return 1
    if not np.isfinite(value) or value < 1:
        return 1
    return min(int(value), max_position)


def click_labels(
    frame: pd.DataFrame, click_column: str = CLICK_LABEL_COLUMN
) -> np.ndarray:
    """取每条曝光的点击标签。

    优先使用曝光级 ``label_ctr``；没有该列时退回 ``event_type == "click"``。两种口径
    都不做「like 也算点击」的扩张，避免把强互动当成点击抬高 CTR。
    """
    if click_column in frame.columns:
        return frame[click_column].to_numpy(dtype=np.float64) > 0.5
    if "event_type" in frame.columns:
        return (frame["event_type"].astype(str) == "click").to_numpy()
    raise ValueError(f"既没有 {click_column} 也没有 event_type，无法确定点击标签")


def estimate_propensity(
    frame: pd.DataFrame,
    *,
    click_column: str = CLICK_LABEL_COLUMN,
    position_column: str = "position",
    max_position: int = DEFAULT_MAX_POSITION,
    prior_strength: float = DEFAULT_PRIOR_STRENGTH,
    floor: float = DEFAULT_PROPENSITY_FLOOR,
    min_impressions_per_bucket: int = 30,
) -> PropensityModel:
    """用各位置点击率之比估计检视概率。

    Args:
        frame: 曝光级交互表，一行一次曝光。
        click_column: 点击标签列名，缺列时回退 event_type。
        position_column: 位置列名。
        max_position: 位置分桶上限。
        prior_strength: Beta 平滑的先验强度（虚拟曝光数）。
        floor: propensity 下限。
        min_impressions_per_bucket: 曝光数低于它的位置桶不单独估计，直接沿用相邻
            浅位桶的概率并记 warning——样本太少的位置桶点击率不可信。

    Returns:
        PropensityModel: 位置桶到检视概率、点击率与告警的完整模型。

    Raises:
        ValueError: 曝光表为空，或没有任何位置列可估计。
    """
    if len(frame) == 0:
        raise ValueError("曝光表为空，无法估计位置偏差")
    if position_column not in frame.columns:
        raise ValueError(f"缺少位置列 {position_column}，无法估计位置偏差")

    clicks = click_labels(frame, click_column).astype(np.float64)
    global_ctr = float(clicks.mean()) if len(clicks) else 0.0
    if global_ctr <= 0.0:
        raise ValueError("全量曝光没有正点击，位置偏差无法估计")

    buckets = np.array(
        [bucket_position(value, max_position) for value in frame[position_column].to_numpy()],
        dtype=np.int64,
    )
    impressions: dict[int, int] = {}
    click_sums: dict[int, int] = {}
    for bucket in np.unique(buckets):
        mask = buckets == bucket
        impressions[int(bucket)] = int(mask.sum())
        click_sums[int(bucket)] = int(clicks[mask].sum())

    # Beta 平滑：alpha 取全局点击率，等价于给每个位置加 prior_strength 次虚拟曝光，
    # 避免低曝光位置出现 0 点击或 100% 点击导致权重失真。
    alpha = max(global_ctr, 1e-6)
    beta = max(1.0 - global_ctr, 1e-6)
    smoothed = {
        bucket: (click_sums[bucket] + prior_strength * alpha)
        / (impressions[bucket] + prior_strength * (alpha + beta))
        for bucket in impressions
    }

    warnings: list[str] = []
    reliable = {
        bucket
        for bucket, count in impressions.items()
        if count >= min_impressions_per_bucket
    }
    if not reliable:
        warnings.append(
            "所有位置桶曝光数都低于 min_impressions_per_bucket，退化为全局点击率"
        )
        reliable = set(smoothed)

    best_bucket = max(
        reliable,
        key=lambda bucket: (smoothed[bucket], -bucket),
    )
    best_ctr = smoothed[best_bucket]
    propensities: dict[int, float] = {}
    for bucket in sorted(impressions):
        if bucket in reliable:
            ratio = smoothed[bucket] / best_ctr
        else:
            # 样本不足的位置桶沿用最近一个更深/更浅的可信桶，宁可保守也不要伪精确。
            neighbor = min(
                reliable,
                key=lambda candidate: (abs(candidate - bucket), candidate),
            )
            ratio = smoothed[neighbor] / best_ctr
            warnings.append(
                f"位置 {bucket} 只有 {impressions[bucket]} 次曝光，沿用位置 {neighbor} 的估计"
            )
        propensities[bucket] = max(min(ratio, 1.0), floor)

    return PropensityModel(
        propensities=propensities,
        impressions=impressions,
        clicks=click_sums,
        global_ctr=global_ctr,
        max_position=max_position,
        floor=floor,
        warnings=warnings,
    )


def ips_weights(
    frame: pd.DataFrame,
    model: PropensityModel,
    *,
    position_column: str = "position",
    max_weight: float = DEFAULT_MAX_WEIGHT,
    normalize: bool = True,
) -> np.ndarray:
    """把位置模型换算成逐条曝光权重。

    Args:
        frame: 曝光级交互表。
        model: :func:`estimate_propensity` 的结果。
        position_column: 位置列名。
        max_weight: 单条权重上限。
        normalize: True 时把权重缩放到均值 1，只改变样本相对贡献，不改学习率量级。

    Returns:
        np.ndarray: 与 ``frame`` 行对齐的 float64 权重。

    Raises:
        ValueError: 曝光表为空或缺少位置列。
    """
    if len(frame) == 0:
        raise ValueError("曝光表为空，无法计算 IPS 权重")
    if position_column not in frame.columns:
        raise ValueError(f"缺少位置列 {position_column}，无法计算 IPS 权重")

    positions = frame[position_column].to_numpy()
    weights = np.array(
        [model.weight_for(position, max_weight) for position in positions],
        dtype=np.float64,
    )
    if normalize:
        mean = float(weights.mean())
        if mean > 0:
            weights = weights / mean
    return weights
