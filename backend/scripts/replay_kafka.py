"""按事件时间把 PostgreSQL 行为回放到 Kafka 的管道验收脚本。

从 ``backend/scripts`` 运行，优先读 ``behavior_event``，为空时回退 ``user_like``，
按 ``TOPIC_MAP`` 将 JSON 发到 like/exposure/comment/follow topic，以验证 Flink 管道。
``speed`` 控制节流，``dry_run`` 只打印。发送非事务，重跑会重复，消费者须幂等。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

import pandas as pd
from tqdm import tqdm

from import_common import DEFAULT_PG_DSN, get_pg_conn

DEFAULT_KAFKA_BOOTSTRAP = os.getenv("KAFKA_BOOTSTRAP", "localhost:9092")
DEFAULT_SPEED = 1.0
TOPIC_MAP = {
    "like": "like_event",
    "click": "exposure_event",
    "comment": "comment_event",
    "follow": "follow_event",
    "view": "exposure_event",
    "dwell": "exposure_event",
    "collect": "like_event",
}


def replay_kafka(
    speed: float = DEFAULT_SPEED, max_events: int = 0, dry_run: bool = False
):
    """读取有序行为并按映射 topic 以可调速度发送。

    ``speed`` 为加速倍数，``max_events=0`` 表示脚本上限内不限量，``dry_run`` 禁止
    Kafka 写入；返回 ``None``。无数据提前返回，DB/Kafka 异常传播。无 exactly-once 或
    回滚保证，重复执行会重放相同事实。
    """
    # 先选择完整行为流或点赞降级流，再保持时间顺序映射 topic 和相对发送延迟。
    print("[1/3] 从PG读取行为数据...")
    with get_pg_conn(DEFAULT_PG_DSN) as conn:
        df = pd.read_sql(
            """
            SELECT user_id, note_id, event_type, scene, position, watch_time, timestamp
            FROM behavior_event
            ORDER BY timestamp ASC
            LIMIT %s
        """,
            conn,
            params=(max_events if max_events > 0 else 10_000_000,),
        )
    if df.empty:
        print("  behavior_event表为空，尝试从user_like回放...")
        with get_pg_conn(DEFAULT_PG_DSN) as conn:
            df = pd.read_sql(
                "SELECT user_id, note_id, created_at AS timestamp FROM user_like ORDER BY created_at ASC",
                conn,
            )
        df["event_type"] = "like"
        df["scene"] = "FEED"
        df["position"] = 1
        df["watch_time"] = 0

    print(f"  行为记录: {len(df):,} 条")
    if df.empty:
        print("  ⚠️ 没有行为数据可回放，请先运行import脚本")
        return

    if not dry_run:
        try:
            from kafka import KafkaProducer

            producer = KafkaProducer(
                bootstrap_servers=DEFAULT_KAFKA_BOOTSTRAP,
                value_serializer=lambda v: json.dumps(v).encode("utf-8"),
                key_serializer=lambda k: str(k).encode("utf-8"),
                acks=1,
                linger_ms=50,
                batch_size=16384,
            )
            print(f"  ✅ Kafka连接成功: {DEFAULT_KAFKA_BOOTSTRAP}")
        except ImportError:
            print("  ❌ 未安装kafka-python，请: pip install kafka-python", file=sys.stderr)
            raise SystemExit(1)
        except Exception as e:
            print(f"  ❌ Kafka连接失败: {e}", file=sys.stderr)
            print("  未显式指定 --dry-run 时不允许静默降级为 dry-run。", file=sys.stderr)
            raise SystemExit(1)

    print(f"[2/3] 回放 {len(df):,} 条行为 (speed={speed}x)...")
    prev_ts = None
    sent = {"like_event": 0, "exposure_event": 0, "comment_event": 0, "follow_event": 0}
    futures = []

    for _, row in tqdm(df.iterrows(), total=len(df), desc="回放"):
        event_type = str(row.get("event_type", "view"))
        topic = TOPIC_MAP.get(event_type, "exposure_event")

        msg = {
            "userId": int(row.user_id),
            "noteId": int(row.note_id),
            "action": "add",
            "event_type": event_type,
            "scene": str(row.get("scene", "FEED")),
            "position": int(row.get("position", 1)),
            "watch_time": int(row.get("watch_time", 0)),
            "timestamp": str(row.timestamp),
        }

        if dry_run:
            if sent[topic] < 5:
                print(f"  [{topic}] {json.dumps(msg)}")
            sent[topic] += 1
        else:
            futures.append(producer.send(topic, key=row.user_id, value=msg))
            sent[topic] += 1

            if prev_ts is not None and speed > 0:
                gap = (pd.Timestamp(row.timestamp) - prev_ts).total_seconds()
                sleep_sec = gap / speed
                if 0 < sleep_sec < 5:
                    time.sleep(sleep_sec)
            prev_ts = pd.Timestamp(row.timestamp)

    if not dry_run:
        # 逐条确认发送结果：send 只入队，失败要在这里暴露，否则 flush 静默丢消息。
        failed = 0
        for fut in futures:
            try:
                fut.get(timeout=30)
            except Exception as e:
                failed += 1
                if failed <= 5:
                    print(f"  ❌ Kafka发送失败: {e}", file=sys.stderr)
        producer.flush(timeout=30)
        producer.close()
        if failed > 0:
            print(f"  ❌ 共 {failed} 条消息发送失败，回放不完整", file=sys.stderr)
            raise SystemExit(1)

    print("\n[3/3] 回放完成！")
    print("=" * 60)
    for topic, count in sent.items():
        print(f"  {topic}: {count:,} 条")
    print("=" * 60)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Kafka行为回放")
    parser.add_argument(
        "--speed", type=float, default=DEFAULT_SPEED, help="回放倍速(0=不等待)"
    )
    parser.add_argument("--max", type=int, default=0, help="最大回放事件数(0=全部)")
    parser.add_argument("--dry-run", action="store_true", help="不实际发Kafka")
    args = parser.parse_args()
    replay_kafka(args.speed, args.max, args.dry_run)
