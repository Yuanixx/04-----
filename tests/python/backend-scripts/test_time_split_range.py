"""ml/scripts/baseline_data.time_based_split 切分比例范围校验回归测试。

训练管线以 ``time_based_split`` 的时间边界切分为契约，比例越界会让训练/验证集
出现空集合。该测试直接导入 ml 训练管线源文件（只依赖 numpy/pandas），不启动
数据库或模型服务。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pandas as pd
import pytest

ML_ROOT = Path(__file__).resolve().parents[3] / "ml"
if str(ML_ROOT) not in sys.path:
    sys.path.insert(0, str(ML_ROOT))

from scripts.baseline_data import time_based_split  # noqa: E402


def _valid_df() -> pd.DataFrame:
    """时间轴合法的三行交互，满足严格时间边界切分前提。"""
    return pd.DataFrame(
        {
            "user_id": [1, 1, 2],
            "note_id": [1, 2, 3],
            "timestamp": [100, 200, 300],
        }
    )


@pytest.mark.parametrize("bad_ratio", [0, 1, -0.1, 1.5, 1.0000001])
def test_time_based_split_rejects_out_of_range_ratio(bad_ratio):
    """测试点：time_based_split 在 val_ratio 越界时应抛 ValueError 而非静默切空集。

    预置：时间轴合法的三行交互 DataFrame 与五个越界比例（开区间 (0,1) 两端、
    负数、超 1、浮点临界）；步骤：逐一以参数化比例调用；预期：全部抛出消息含
    "验证集比例" 的 ValueError。防止空验证集让训练指标失去意义。
    """
    with pytest.raises(ValueError, match="验证集比例"):
        time_based_split(_valid_df(), val_ratio=bad_ratio)


def test_time_based_split_accepts_valid_ratio():
    """测试点：合法 val_ratio 应返回非空且时间严格分离的训练/验证索引。

    预置：三行时间递增交互（100/200/300）；步骤：val_ratio=0.2 切分后取两侧
    时间戳极值比较；预期：训练最大时间戳严格小于验证最小时间戳，且两侧索引
    均非空。保证"按时间边界切分"的管线契约不被破坏。
    """
    train_idx, val_idx = time_based_split(_valid_df(), val_ratio=0.2)
    assert len(train_idx) > 0
    assert len(val_idx) > 0
    train_ts = _valid_df().iloc[train_idx]["timestamp"].max()
    val_ts = _valid_df().iloc[val_idx]["timestamp"].min()
    assert train_ts < val_ts


def test_time_based_split_tiny_ratio_still_yields_one_validation_row():
    """测试点：极小但合法的 val_ratio 应保证验证集至少 1 行（下限夹取边界）。

    预置：三行时间递增交互（100/200/300）与 val_ratio=0.0001（round 后为 0）；
    步骤：切分并检查两侧规模与时间分离；
    预期：训练 2 行、验证恰 1 行（末条时间戳 300），训练最大时间戳严格小于
    验证最小时间戳。防止"合法比例产生空验证集"的退化路径。
    """
    df = _valid_df()
    train_idx, val_idx = time_based_split(df, val_ratio=0.0001)
    assert len(train_idx) == 2
    assert list(val_idx) == [2]
    assert df.iloc[train_idx]["timestamp"].max() < df.iloc[val_idx]["timestamp"].min()
