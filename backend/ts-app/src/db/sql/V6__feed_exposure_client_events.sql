-- V6：区分「返回页面」与「客户端可视确认」两种曝光，并给客户端事件加幂等键。
--
-- 背景：V5 的 feed_exposure 只有「某会话把某笔记放进返回页」这一层事实，
-- 无法证明用户真的看见了卡片。把返回页当曝光会制造两类污染：
--   1) 首屏之外的卡片从未进入视口，却被计为曝光，CTR 分母虚高；
--   2) 由这些「假曝光」派生的未点击负样本会把用户真正喜欢的内容标成负例。
-- 因此本迁移补充事件来源字段：source='PAGE' 是候选曝光（服务端返回即写），
-- source='CLIENT' 是客户端可视区确认曝光（唯一可用于训练与负样本的来源）。
ALTER TABLE feed_exposure
    ADD COLUMN IF NOT EXISTS event_id      VARCHAR(64),
    ADD COLUMN IF NOT EXISTS source        VARCHAR(16) NOT NULL DEFAULT 'PAGE',
    ADD COLUMN IF NOT EXISTS dwell_ms      INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS visible_ratio DOUBLE PRECISION;

COMMENT ON COLUMN feed_exposure.source IS 'PAGE=服务端返回页面的候选曝光；CLIENT=客户端可视区确认曝光（训练与负样本只认这一种）';
COMMENT ON COLUMN feed_exposure.event_id IS '客户端上报事件 ID；同一用户重复上报只落一行，PAGE 行恒为 NULL';
COMMENT ON COLUMN feed_exposure.dwell_ms IS '客户端在可视区内累计停留毫秒；PAGE 行为 0';
COMMENT ON COLUMN feed_exposure.visible_ratio IS '上报时刻可见面积占比 0..1；PAGE 行为 NULL';

-- 幂等：客户端重试、批量重发、离线补发都不得重复计曝光。
-- PostgreSQL 的唯一索引把 NULL 视为互不相等，因此 PAGE 行（event_id IS NULL）
-- 可以无限多行，而 CLIENT 行的 (user_id, event_id) 唯一。
CREATE UNIQUE INDEX IF NOT EXISTS uq_feed_exposure_user_event
    ON feed_exposure(user_id, event_id);

-- 归因与训练取样：只按真实曝光建部分索引，避免把 PAGE 候选行读进热路径。
CREATE INDEX IF NOT EXISTS idx_feed_exposure_client_time
    ON feed_exposure(user_id, exposed_at DESC)
    WHERE source = 'CLIENT';
