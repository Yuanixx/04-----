"""从 PostgreSQL/Redis 重建 Elasticsearch ``notes`` 索引的维护脚本。

从 ``backend/scripts`` 运行，以 PG 公开已审核笔记为事实字段，以 Redis 统计为派生计数，
按 ``MAPPING`` 批量写 ES。``recreate`` 会删除并重建索引；默认只更新且不清陈旧文档。
三个存储无跨系统快照或回滚，中途失败可重跑，最终一致性依赖源数据稳定。
"""

from __future__ import annotations

import argparse
import os

import pandas as pd
from tqdm import tqdm

from import_common import get_pg_conn, get_redis_conn

DEFAULT_ES_URL = os.getenv("ES_URL", "http://localhost:9200")
DEFAULT_INDEX = "notes"
BULK_SIZE = 500

MAPPING = {
    "mappings": {
        "properties": {
            "id": {"type": "long"},
            "title": {
                "type": "text",
                "analyzer": "ik_max_word",
                "search_analyzer": "ik_smart",
            },
            "content": {
                "type": "text",
                "analyzer": "ik_max_word",
                "search_analyzer": "ik_smart",
            },
            "userId": {"type": "long"},
            "authorName": {"type": "keyword"},
            "categoryId": {"type": "integer"},
            "tags": {"type": "keyword"},
            "status": {"type": "keyword"},
            "likeCount": {"type": "integer"},
            "commentCount": {"type": "integer"},
            "createdAt": {"type": "date"},
        }
    }
}


def reindex_es(
    es_url: str = DEFAULT_ES_URL, index: str = DEFAULT_INDEX, recreate: bool = False
):
    """读取可见笔记及统计并批量索引到 Elasticsearch。

    ``es_url/index`` 指定目标，``recreate`` 控制破坏性重建；缺依赖时提示并返回，连接或
    bulk 异常传播。固定文档 ID 令重复写覆盖式幂等，但重建窗口可能不可用，默认模式不
    删除源端已消失文档。
    """
    # 先准备索引 mapping，再组合 PG 事实字段与 Redis 派生统计，最后分批 bulk。
    try:
        from elasticsearch import Elasticsearch, helpers
    except ImportError:
        print("请先安装: pip install elasticsearch")
        return

    es = Elasticsearch(es_url)

    if recreate:
        if es.indices.exists(index=index):
            es.indices.delete(index=index)
            print(f"  已删除旧索引: {index}")
        es.indices.create(index=index, **MAPPING)
        print(f"  已创建新索引: {index}")

    print("[1/3] 从PG读取笔记...")
    with get_pg_conn() as conn:
        df = pd.read_sql(
            """
            SELECT n.id, n.title, n.content, n.user_id, u.nickname AS author_name,
                   n.category_id, n.status, n.created_at,
                   array_agg(nt.tag) FILTER (WHERE nt.tag IS NOT NULL) AS tags
            FROM note n
            LEFT JOIN cc_user u ON n.user_id = u.id
            LEFT JOIN note_tag nt ON n.id = nt.note_id
            WHERE n.status = 'APPROVED' AND n.visibility = 'PUBLIC'
            GROUP BY n.id, u.nickname
        """,
            conn,
        )
    print(f"  笔记数: {len(df):,}")

    print("[2/3] 从Redis读取统计...")
    with get_redis_conn() as r:
        stats_map = {}
        for nid in tqdm(df.id, desc="读Redis"):
            key = f"note:{int(nid)}:stats"
            stats = r.hgetall(key)
            if stats:
                stats_map[int(nid)] = {k: int(v) for k, v in stats.items()}

    print("[3/3] 批量写入ES...")
    actions = []
    for _, row in tqdm(df.iterrows(), total=len(df), desc="写入ES"):
        nid = int(row.id)
        s = stats_map.get(nid, {})
        actions.append(
            {
                "_index": index,
                "_id": nid,
                "_source": {
                    "id": nid,
                    "title": str(row.title or ""),
                    "content": str(row.content or ""),
                    "userId": int(row.user_id),
                    "authorName": str(row.author_name or ""),
                    "categoryId": int(row.category_id) if row.category_id else None,
                    "tags": list(row.tags) if isinstance(row.tags, (list,)) else [],
                    "status": str(row.status or ""),
                    "likeCount": s.get("like_count", 0),
                    "commentCount": s.get("comment_count", 0),
                    "createdAt": str(row.created_at),
                },
            }
        )
        if len(actions) >= BULK_SIZE:
            helpers.bulk(es, actions)
            actions = []
    if actions:
        helpers.bulk(es, actions)

    print(f"✅ ES索引重建完成！写入 {len(df):,} 条笔记到索引 {index}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="ES notes索引重建")
    parser.add_argument("--index", default=DEFAULT_INDEX)
    parser.add_argument("--recreate", action="store_true", help="删除重建索引")
    parser.add_argument("--es-url", default=DEFAULT_ES_URL)
    args = parser.parse_args()
    reindex_es(args.es_url, args.index, args.recreate)
