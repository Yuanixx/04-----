"""后端数据脚本共享的连接、清洗、ID 映射与批量写入工具。

本模块由 ``backend/scripts`` 目录内的导入和维护脚本直接导入，输入来自环境变量、
数据库游标或原始数据字段，输出为受上下文管理器约束的连接、规范化值及写入计数。
数据契约以 PostgreSQL 的 ``cc_user/note/category`` 等表和 Redis 推荐键为准；函数
可能提交 PostgreSQL 事务或更新 Redis Hash/String/ZSet。连接始终在退出 ``with``
时关闭，但批量提交不是全局原子的，失败后重跑是否幂等取决于调用 SQL 的冲突策略。
"""

from __future__ import annotations

import json
import os
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator

import pandas as pd
import psycopg2
import psycopg2.extras
import redis
from tqdm import tqdm

DEFAULT_PG_DSN = os.getenv(
    "PG_DSN", "postgresql://recsys:recsys123@localhost:5432/recsys"
)
DEFAULT_REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
# 数据集根目录：优先 DATASETS_DIR 环境变量；未设置时回退到仓库根下的 datasets/，
# 避免硬编码 Windows 盘符导致其他平台直接失败。
DEFAULT_DATA_DIR = Path(
    os.getenv("DATASETS_DIR", str(Path(__file__).resolve().parents[2] / "datasets"))
)
# 单页 10 万行：足够大让千万级导入只提交几十次，又不会把单个事务撑到
# PostgreSQL 无法处理的体积；execute_values 在内存中物化整页，页再大徒增内存。
BATCH_SIZE = 100_000

# 热榜分权重唯一来源：backend/ts-app/src/recommend/feature-contracts/hot-score-v1.json，
# 与 TS 在线投影（behavior-state-projector）共用同一契约，禁止在本文件单独改权重。
HOT_SCORE_CONTRACT = (
    Path(__file__).resolve().parents[2]
    / "backend"
    / "ts-app"
    / "src"
    / "recommend"
    / "feature-contracts"
    / "hot-score-v1.json"
)
# 契约必需键：与 TS 侧 HotScoreWeights 接口一一对应，缺任一键都必须 fail-fast。
REQUIRED_HOT_SCORE_KEYS = ("like", "comment", "collect", "share")


def load_hot_score_weights() -> dict[str, float]:
    """读取热榜分权重契约；文件缺失、格式非法或缺少必需键时抛错，避免静默使用过期权重。"""
    with open(HOT_SCORE_CONTRACT, encoding="utf-8") as f:
        weights = json.load(f)["weights"]
    missing = [k for k in REQUIRED_HOT_SCORE_KEYS if k not in weights]
    if missing:
        raise ValueError(
            f"热榜分权重契约缺少必需键 {missing}：{HOT_SCORE_CONTRACT}"
        )
    return {k: float(v) for k, v in weights.items()}


HOT_SCORE_WEIGHTS = load_hot_score_weights()


@contextmanager
def get_pg_conn(
    dsn: str = DEFAULT_PG_DSN,
) -> Iterator[psycopg2.extensions.connection]:
    """打开 PostgreSQL 连接并在上下文退出时关闭。

    ``dsn`` 为 psycopg2 连接串；生成连接对象，不自动提交或回滚。连接异常原样传播，
    调用者负责事务边界，因此重复执行效果由调用者的 SQL 决定。
    """
    conn = psycopg2.connect(dsn)
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def get_redis_conn(url: str = DEFAULT_REDIS_URL) -> Iterator[redis.Redis]:
    """打开启用字符串解码的 Redis 连接并在上下文退出时关闭。

    ``url`` 为 Redis URL；生成 ``redis.Redis`` 客户端。建连/命令异常原样传播，函数
    本身不读写键，因而可重复调用且无持久化副作用。
    """
    r = redis.Redis.from_url(url, decode_responses=True)
    try:
        yield r
    finally:
        r.close()


def batch_insert(
    cur: psycopg2.extensions.cursor,
    sql: str,
    rows: Iterable[tuple],
    page_size: int = BATCH_SIZE,
    desc: str = "",
) -> int:
    """用 ``execute_values`` 分页插入行并在每页后提交。

    ``cur`` 必须绑定可提交的 psycopg2 连接，``sql`` 含 values 占位，``rows`` 会一次性
    物化，``page_size`` 控制提交粒度，``desc`` 仅影响进度条。返回输入行数；数据库或
    类型错误原样传播。已提交页不会自动回滚，重跑是否幂等由 SQL 唯一键/冲突子句决定。
    """
    rows = list(rows)
    if not rows:
        return 0
    for i in tqdm(range(0, len(rows), page_size), desc=desc or "批量插入"):
        batch = rows[i : i + page_size]
        psycopg2.extras.execute_values(cur, sql, batch)
        cur.connection.commit()
    return len(rows)


class IdMapper:
    """单次进程内把外部 ID 连续映射到指定 offset。

    offset 没有上界、来源命名空间或数据库区间预留，因此它不能保证不同导入脚本之间
    不碰撞；多数据源混灌前必须改用持久化 source-aware 映射或数据库生成 ID。
    """

    def __init__(self, offset: int):
        """以 ``offset`` 为首个新 ID 初始化进程内映射；不访问外部存储。"""
        self.offset = offset
        self._map: dict[Any, int] = {}
        self._next = offset

    def map(self, old_id: Any) -> int:
        """返回外部 ID 的稳定进程内映射；首次出现会分配递增 ID。"""
        if old_id not in self._map:
            self._map[old_id] = self._next
            self._next += 1
        return self._map[old_id]

    def __contains__(self, old_id: Any) -> bool:
        """判断外部 ID 是否已映射，不分配新 ID。"""
        return old_id in self._map

    def __len__(self) -> int:
        """返回已分配映射数，无外部副作用。"""
        return len(self._map)

    @property
    def mapped_new_ids(self) -> set[int]:
        """返回当前新 ID 的副本集合；调用者修改集合不会影响映射器。"""
        return set(self._map.values())

    @property
    def mapped_old_ids(self) -> list[Any]:
        """返回已映射外部 ID 的副本列表（保持插入顺序）；调用者修改不会影响映射器。"""
        return list(self._map.keys())

    @property
    def first_mapped_old_id(self) -> Any | None:
        """返回最早映射的外部 ID（插入序第一个），无映射时返回 None。

        供调用方在缺少首选来源时回退到"任意已映射用户"，避免直接访问私有 ``_map``。
        """
        return next(iter(self._map), None)


def clean_text(s: Any, max_len: int | None = None) -> str:
    """把标量规范为去首尾空白的文本，并按 ``max_len`` 截断。

    ``None``/pandas 缺失值返回空串，其余值经 ``str`` 转换；不访问外部资源，输入相同
    时结果确定。无法由 ``pd.isna`` 判定的复合对象可能抛出类型/真值异常。
    """
    if pd.isna(s) or s is None:
        return ""
    s = str(s).strip()
    if max_len and len(s) > max_len:
        s = s[:max_len]
    return s


def map_gender(g: Any) -> str:
    """把常见中英文及数字性别值映射为 ``MALE/FEMALE/UNKNOWN``。

    未识别或缺失值统一返回 ``UNKNOWN``；无 I/O、副作用且确定可重复。
    """
    if pd.isna(g):
        return "UNKNOWN"
    g = str(g).strip().upper()
    # 数字编码来自各公开数据集：1/0 分别是男/女，与 MySQL 常见约定一致。
    if g in ("M", "MALE", "男", "1"):
        return "MALE"
    if g in ("F", "FEMALE", "女", "0"):
        return "FEMALE"
    return "UNKNOWN"


def parse_tag_list(s: Any) -> list[str]:
    """把列表、Python/JSON 列表文本或 ``#`` 分隔文本规范为标签列表。

    无法解析的文本回退为最多十个 ``#`` 分段；空值返回空列表。解析失败被有意吞掉，
    函数不做去重或长度裁剪，无外部副作用且对同一输入确定。
    """
    import ast
    import json

    # 列表先于 isna 检查：pd.isna 对非标量（list）会抛真值歧义错误，而列表正是文档化输入。
    if isinstance(s, list):
        return [str(t).strip() for t in s if str(t).strip()]
    if s is None or (not isinstance(s, str) and pd.isna(s)):
        return []
    if not s:
        return []
    try:
        parsed = ast.literal_eval(str(s))
        if isinstance(parsed, list):
            return [str(t).strip() for t in parsed if str(t).strip()]
    except (ValueError, TypeError, SyntaxError):
        pass
    try:
        parsed = json.loads(str(s))
        if isinstance(parsed, list):
            return [str(t).strip() for t in parsed if str(t).strip()]
    except (ValueError, TypeError, SyntaxError):
        pass
    # 兜底按 '#' 切分并限制 10 个：多数源的 tag 列是 '#tag1#tag2...' 形式，
    # 限制上限防止脏字段（如整段文本）膨胀标签表，超出部分丢弃不报错。
    return [t.strip() for t in str(s).split("#") if t.strip()][:10]


def init_categories(
    cur: psycopg2.extensions.cursor, category_names: Iterable[str]
) -> dict[str, int]:
    """确保分类名称存在并返回完整的 ``name -> id`` 映射。

    ``cur`` 指向含 ``category`` 表的 PostgreSQL；名称会清洗并截至 50 字符。函数读取
    现有分类、插入缺失项并提交一次；数据库异常传播。串行重跑通常幂等，但并发调用仍
    依赖数据库唯一约束避免同名竞态。
    """
    name_to_id: dict[str, int] = {}
    cur.execute("SELECT id, name FROM category")
    for cid, name in cur.fetchall():
        name_to_id[name] = cid
    for name in category_names:
        # 分类名按 50 字符截断：与前端分类下拉最长展示宽度一致，过长名称会破坏布局。
        name = clean_text(name, 50)
        if not name or name in name_to_id:
            continue
        # sort 用当前映射数保证新分类按首次出现顺序排列；依赖插入顺序，不得改为随机/固定值。
        cur.execute(
            "INSERT INTO category(name, sort, status, created_at) VALUES(%s, %s, 'ACTIVE', NOW()) RETURNING id",
            (name, len(name_to_id)),
        )
        name_to_id[name] = cur.fetchone()[0]
    cur.connection.commit()
    return name_to_id


def write_note_stats(
    r: redis.Redis,
    note_id: int,
    stats: dict[str, int],
    pipe: redis.client.Pipeline | None = None,
) -> None:
    """把笔记统计投影到 Redis Hash、点赞 String 与热榜 ZSet。

    ``stats`` 的键值写入 ``note:{id}:stats``；存在点赞数时同步独立键，并按点赞、评论、
    点击计算热度。可传外部 pipeline 延迟执行，否则立即执行。相同输入覆盖式写入基本
    幂等，但旧统计字段和热榜成员不会因零分自动删除；Redis 异常原样传播。
    """
    own_pipe = pipe is None
    if own_pipe:
        pipe = r.pipeline(transaction=False)
    key = f"note:{note_id}:stats"
    pipe.hset(key, mapping={k: str(v) for k, v in stats.items()})
    if "like_count" in stats:
        pipe.set(f"note:{note_id}:like_count", str(stats["like_count"]))
    # 热榜分权重来自 hot-score-v1.json 契约（like=1, comment=2, collect=3, share=2；
    # click 不参与热榜分），与 TS 在线投影共用同一来源，改契约会同时改变两端。
    hot_score = (
        stats.get("like_count", 0) * HOT_SCORE_WEIGHTS["like"]
        + stats.get("comment_count", 0) * HOT_SCORE_WEIGHTS["comment"]
        + stats.get("collect_count", 0) * HOT_SCORE_WEIGHTS["collect"]
        + stats.get("share_count", 0) * HOT_SCORE_WEIGHTS["share"]
    )
    if hot_score > 0:
        pipe.zadd("rec:hot:last_24h", {str(note_id): float(hot_score)})
    if own_pipe:
        pipe.execute()
