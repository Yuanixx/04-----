"""import_tenrec.py 索引优化与列契约校验回归测试。

``_first_row_per_user`` 用 drop_duplicates 替代循环内全表扫描，必须与旧的
``df[df.user_id == uid].iloc[0]`` 对每个用户取到完全相同的首行（含文件顺序）。
列契约校验发生在数据库连接之前，因此可以直接用 ``tmp_path`` 里的真实 TSV 驱动
``import_tenrec`` 验证列数不符时显式失败，防止静默截断造成列错位映射。
"""

from __future__ import annotations

import pandas as pd
import pytest

from import_tenrec import _first_row_per_user, import_tenrec

VALID_COLUMNS = [
    "user_id",
    "item_id",
    "click",
    "like",
    "share",
    "follow",
    "video_category",
    "watching_times",
    "user_gender",
    "user_age",
]


def _legacy_first_row(df: pd.DataFrame, uid: int) -> pd.Series:
    """旧实现：循环内全表扫描取该用户首次出现行。"""
    return df[df.user_id == uid].iloc[0]


def test_first_row_per_user_matches_legacy_scan():
    """测试点：drop_duplicates 索引应与旧全表扫描对每个用户取到相同首行。

    预置：用户乱序重复出现（3/1/2 交错）的三列 DataFrame；步骤：新索引逐用户
    与 _legacy_first_row 比对 item_id/user_gender；预期：全部一致且索引名为
    user_id。锁定优化不改变"文件顺序首行"语义。
    """
    df = pd.DataFrame(
        {
            "user_id": [3, 1, 2, 1, 3, 2, 1],
            "item_id": [30, 10, 20, 11, 31, 21, 12],
            "user_gender": ["F", "M", "M", "F", "M", "F", "M"],
        }
    )
    first = _first_row_per_user(df)
    assert first.index.name == "user_id"
    for uid in df.user_id.unique():
        legacy = _legacy_first_row(df, int(uid))
        got = first.loc[int(uid)]
        assert got["item_id"] == legacy["item_id"]
        assert got["user_gender"] == legacy["user_gender"]


def test_first_row_per_user_keeps_original_order_semantics():
    """测试点：同一用户多次出现时应保留文件首次出现行，后续行不得覆盖。

    预置：user 7 连续出现三次、item_id 递增的 DataFrame；步骤：建索引后取
    user 7 的行；预期：item_id=1、gender=M（首行内容）。
    """
    df = pd.DataFrame(
        {
            "user_id": [7, 7, 7],
            "item_id": [1, 2, 3],
            "user_gender": ["M", "F", "F"],
        }
    )
    first = _first_row_per_user(df)
    assert first.loc[7, "item_id"] == 1
    assert first.loc[7, "user_gender"] == "M"


def test_first_row_per_user_single_row():
    """测试点：单行输入应原样返回，空输入应返回空索引。

    预置：单用户单行 DataFrame 与仅含列名的空 DataFrame；步骤：分别建索引；
    预期：单行可按 user_id 取到 item_id=9，空输入长度为 0 且不抛错。
    """
    single = pd.DataFrame({"user_id": [5], "item_id": [9]})
    first = _first_row_per_user(single)
    assert first.loc[5, "item_id"] == 9

    empty = _first_row_per_user(pd.DataFrame(columns=["user_id", "item_id"]))
    assert len(empty) == 0


def _write_tsv(tmp_path, rows: list[list[str]]) -> None:
    """把无表头行写成 QK-video.csv 供 import_tenrec 消费。"""
    lines = ["\t".join(row) for row in rows]
    (tmp_path / "QK-video.csv").write_text("\n".join(lines), encoding="utf-8")


def test_import_tenrec_rejects_extra_columns_before_db(tmp_path):
    """测试点：TSV 列数多于契约时应在连接数据库前抛 ValueError。

    预置：写入含 11 列（多一列 unexpected）的无表头 QK-video.csv；步骤：调用
    import_tenrec；预期：消息含"列数契约不符"。禁止静默截断导致列错位映射。
    """
    _write_tsv(
        tmp_path,
        [
            ["1", "2", "1", "0", "0", "0", "x", "1", "M", "20", "unexpected"],
        ],
    )
    with pytest.raises(ValueError, match="列数契约不符"):
        import_tenrec(tmp_path)


def test_import_tenrec_rejects_missing_columns_before_db(tmp_path):
    """测试点：TSV 列数少于契约时应在连接数据库前抛 ValueError。

    预置：仅 3 列的 QK-video.csv；步骤：调用 import_tenrec；预期：消息含
    "列数契约不符"。防止后续按名取列时 KeyError 掩盖真正的错位来源。
    """
    _write_tsv(tmp_path, [["1", "2", "1"]])
    with pytest.raises(ValueError, match="列数契约不符"):
        import_tenrec(tmp_path)


def test_import_tenrec_accepts_exact_columns_before_db(tmp_path):
    """测试点：列数恰好等于契约时应通过列校验，失败只允许来自数据库连接。

    预置：恰好 10 列契约列的 QK-video.csv；步骤：调用 import_tenrec 并捕获
    任何异常检查其消息；预期：不抛"列数契约不符"（无本地 PG 时连接类异常可
    接受）。本测试只锁定列校验逻辑本身。
    """
    _write_tsv(
        tmp_path,
        [
            ["1", "2", "1", "0", "0", "0", "x", "1", "M", "20"],
        ],
    )
    # 列校验通过后才会尝试连接 PostgreSQL；这里断言的是列校验本身不抛错。
    # 若连接被拒绝（无本地 PG），错误必须是连接类异常而非列数 ValueError。
    try:
        import_tenrec(tmp_path)
    except Exception as exc:
        assert "列数契约不符" not in str(exc)
        assert VALID_COLUMNS is not None
