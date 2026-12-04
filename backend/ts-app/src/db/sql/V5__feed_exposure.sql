-- V5：Feed 曝光事实表。
-- 每行代表"某会话把某笔记展示给某用户"，experiment/bucket 由在线分桶写入，
-- 供 ml/scripts/ab_analysis.py 做 SRM 卡方检验与分组指标对比。
CREATE TABLE IF NOT EXISTS feed_exposure (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL,
    session_id  VARCHAR(64) NOT NULL,
    note_id     BIGINT NOT NULL,
    position    INT NOT NULL DEFAULT 0,
    experiment  VARCHAR(64) NOT NULL DEFAULT '',
    bucket      VARCHAR(32) NOT NULL DEFAULT 'control',
    exposed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE feed_exposure IS 'Feed 曝光事实：每行一次展示，携带实验分桶，供离线 A/B 分析导出';
COMMENT ON COLUMN feed_exposure.experiment IS '命中的实验名；空串表示未进入任何实验';
COMMENT ON COLUMN feed_exposure.bucket IS '用户在该实验中的变体名；未进入实验时为 control';

-- 用户近期曝光：个人曝光回放与跨会话去重按 (user, 时间) 读取。
CREATE INDEX IF NOT EXISTS idx_feed_exposure_user_time ON feed_exposure(user_id, exposed_at DESC);

-- 实验分组统计：离线分析按 (experiment, bucket, 时间窗口) 聚合。
CREATE INDEX IF NOT EXISTS idx_feed_exposure_exp_bucket_time ON feed_exposure(experiment, bucket, exposed_at DESC);

-- 笔记维度曝光：CTR 与展示位置偏差分析需要按笔记回溯曝光。
CREATE INDEX IF NOT EXISTS idx_feed_exposure_note_time ON feed_exposure(note_id, exposed_at DESC);
