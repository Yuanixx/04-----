-- V8：行为事实表补客户端事件幂等键，承接点击/停留/分享三类客户端事实。
--
-- 背景：like/collect/comment 由领域服务在提交后投递 Kafka，消费者统一投影成
-- behavior_event；但 click/dwell/share 没有任何生产者，六目标里的点击率、停留、
-- 分享标签因此永远为空。本迁移为客户端直报补上幂等键：同一 (user_id, event_id)
-- 重复上报只算一次，网络重试与页面隐藏时的补发都不会放大样本。
--
-- 唯一索引把 NULL 视为互不相等：历史行与 Kafka 投影行 event_id 为 NULL，
-- 不受约束影响；只有客户端直报行参与去重。
ALTER TABLE behavior_event
    ADD COLUMN IF NOT EXISTS event_id VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_behavior_event_user_event
    ON behavior_event(user_id, event_id);

COMMENT ON COLUMN behavior_event.event_id IS '客户端行为事件幂等键（click/dwell/share），Kafka 投影行为 NULL';

-- 归因导出按事件类型 + 时间读取客户端事实，部分索引避免扫全表。
CREATE INDEX IF NOT EXISTS idx_behavior_event_client_time
    ON behavior_event(event_type, timestamp)
    WHERE event_id IS NOT NULL;
