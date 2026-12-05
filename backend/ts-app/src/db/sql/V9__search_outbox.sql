-- 事务性 outbox：把「业务写库」与「索引事件投递」从两个独立动作变成一条原子写入。
-- 背景：此前状态变更在事务提交后 fire-and-forget 发 Kafka，进程若在提交与投递之间崩溃，
-- 事件永久丢失，ES 索引就再也补不回来（只有全量重建能救）。改为事务内写一行 outbox，
-- 由 relay 后台搬运到 Kafka，崩溃后重启会继续投递未发出的行。
CREATE TABLE IF NOT EXISTS search_outbox (
    id           BIGSERIAL PRIMARY KEY,
    topic        VARCHAR(64) NOT NULL,
    message_key  VARCHAR(64) NOT NULL,
    aggregate_id BIGINT NOT NULL,
    payload      JSONB NOT NULL,
    -- PENDING=待投递 / PUBLISHED=已投递 / FAILED=连续失败达上限，停止自动重试待人工处理。
    status       VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    -- 已尝试次数：既用于指数退避，也用于判定是否放弃自动重试。
    attempts     INT NOT NULL DEFAULT 0,
    -- 下次可投递时间：失败后向后推移，使故障恢复期内不空转。
    available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ,
    last_error   TEXT
);

ALTER TABLE search_outbox DROP CONSTRAINT IF EXISTS search_outbox_status_check;
ALTER TABLE search_outbox ADD CONSTRAINT search_outbox_status_check
    CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED'));

-- 部分索引：relay 只查 PENDING，索引也只覆盖 PENDING 行，表随历史增长不影响取件代价。
CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
    ON search_outbox (available_at, id) WHERE status = 'PENDING';
-- 排查用：按笔记反查事件轨迹（为什么这条笔记没有索引）。
CREATE INDEX IF NOT EXISTS idx_search_outbox_aggregate
    ON search_outbox (aggregate_id, id DESC);

COMMENT ON TABLE search_outbox IS '事务性 outbox：业务事务内落库、relay 搬运到 Kafka 的索引事件，保证提交即最终投递';
COMMENT ON COLUMN search_outbox.status IS 'PENDING=待投递；PUBLISHED=已投递；FAILED=超过重试上限，停止自动重试待人工重投';
COMMENT ON COLUMN search_outbox.available_at IS '下次可投递时间，投递失败后按指数退避向后推移';
