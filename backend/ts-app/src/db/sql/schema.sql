-- RecSys 平台数据库结构
-- 目标数据库：PostgreSQL 16

-- 为 note_embedding 表启用 pgvector 扩展
CREATE EXTENSION IF NOT EXISTS vector;

-- 用户表
CREATE TABLE IF NOT EXISTS cc_user (
    id           BIGSERIAL PRIMARY KEY,
    nickname     VARCHAR(50) NOT NULL,
    email        VARCHAR(100) UNIQUE,
    phone        VARCHAR(20) UNIQUE,
    password     VARCHAR(255) NOT NULL,
    avatar_url   VARCHAR(500),
    bio          TEXT DEFAULT '',
    gender       VARCHAR(10) DEFAULT 'UNKNOWN',
    role         VARCHAR(20) NOT NULL DEFAULT 'USER',
    status       VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_email ON cc_user(email);
CREATE INDEX IF NOT EXISTS idx_user_status ON cc_user(status);
CREATE INDEX IF NOT EXISTS idx_user_created ON cc_user(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_status_created ON cc_user(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_role_created ON cc_user(role, created_at DESC, id DESC);

-- 笔记表
CREATE TABLE IF NOT EXISTS note (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL CONSTRAINT fk_note_user REFERENCES cc_user(id),
    title         VARCHAR(200) NOT NULL,
    content       TEXT,
    visibility    VARCHAR(20) NOT NULL DEFAULT 'PUBLIC',
    status        VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    category_id   INT,
    location_lat  DECIMAL(10,7),
    location_lng  DECIMAL(10,7),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_note_user ON note(user_id);
CREATE INDEX IF NOT EXISTS idx_note_status ON note(status);
CREATE INDEX IF NOT EXISTS idx_note_created ON note(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_note_user_created ON note(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_note_status_created ON note(status, created_at DESC);

-- 笔记图片表
CREATE TABLE IF NOT EXISTS note_image (
    id          BIGSERIAL PRIMARY KEY,
    note_id     BIGINT NOT NULL CONSTRAINT fk_note_image_note REFERENCES note(id) ON DELETE CASCADE,
    url         VARCHAR(500) NOT NULL,
    width       INT,
    height      INT,
    sort_order  INT NOT NULL DEFAULT 0,
    status      VARCHAR(20) NOT NULL DEFAULT 'UPLOADED',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_note_image_note ON note_image(note_id);
CREATE INDEX IF NOT EXISTS idx_note_image_feed ON note_image(note_id, status, sort_order);

-- 笔记标签表
CREATE TABLE IF NOT EXISTS note_tag (
    note_id BIGINT NOT NULL CONSTRAINT fk_note_tag_note REFERENCES note(id) ON DELETE CASCADE,
    tag     VARCHAR(50) NOT NULL,
    PRIMARY KEY (note_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_note_tag_tag_note ON note_tag(tag, note_id);

-- 分类表
CREATE TABLE IF NOT EXISTS category (
    id        SERIAL PRIMARY KEY,
    name      VARCHAR(50) NOT NULL,
    parent_id INT REFERENCES category(id),
    icon      VARCHAR(200),
    sort      INT NOT NULL DEFAULT 0,
    status    VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 点赞表
CREATE TABLE IF NOT EXISTS user_like (
    user_id    BIGINT NOT NULL CONSTRAINT fk_user_like_user REFERENCES cc_user(id) ON DELETE CASCADE,
    note_id    BIGINT NOT NULL CONSTRAINT fk_user_like_note REFERENCES note(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, note_id)
);
CREATE INDEX IF NOT EXISTS idx_user_like_note_user ON user_like(note_id, user_id);

-- 收藏表
CREATE TABLE IF NOT EXISTS user_favorite (
    user_id    BIGINT NOT NULL CONSTRAINT fk_user_favorite_user REFERENCES cc_user(id) ON DELETE CASCADE,
    note_id    BIGINT NOT NULL CONSTRAINT fk_user_favorite_note REFERENCES note(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, note_id)
);
CREATE INDEX IF NOT EXISTS idx_user_favorite_note ON user_favorite(note_id);

-- 评论表
CREATE TABLE IF NOT EXISTS comment (
    id         BIGSERIAL PRIMARY KEY,
    note_id    BIGINT NOT NULL CONSTRAINT fk_comment_note REFERENCES note(id) ON DELETE CASCADE,
    user_id    BIGINT NOT NULL CONSTRAINT fk_comment_user REFERENCES cc_user(id) ON DELETE CASCADE,
    content    TEXT NOT NULL,
    parent_id  BIGINT REFERENCES comment(id),
    root_id    BIGINT REFERENCES comment(id),
    status     VARCHAR(20) NOT NULL DEFAULT 'VISIBLE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_comment_note_status_created ON comment(note_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comment_root_status_created ON comment(root_id, status, created_at);

-- 关注表
CREATE TABLE IF NOT EXISTS follow (
    follower_id BIGINT NOT NULL CONSTRAINT fk_follow_follower REFERENCES cc_user(id) ON DELETE CASCADE,
    followee_id BIGINT NOT NULL CONSTRAINT fk_follow_followee REFERENCES cc_user(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (follower_id, followee_id),
    CONSTRAINT chk_follow_not_self CHECK (follower_id <> followee_id)
);
CREATE INDEX IF NOT EXISTS idx_follow_followee_follower ON follow(followee_id, follower_id);
CREATE INDEX IF NOT EXISTS idx_follow_followee_created ON follow(followee_id, created_at DESC, follower_id);
CREATE INDEX IF NOT EXISTS idx_follow_follower_created ON follow(follower_id, created_at DESC, followee_id);

-- 通知表
CREATE TABLE IF NOT EXISTS notification (
    id         BIGSERIAL PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES cc_user(id),
    type       VARCHAR(20) NOT NULL,
    title      VARCHAR(200) NOT NULL,
    content    TEXT,
    actor_id   BIGINT,
    note_id    BIGINT REFERENCES note(id),
    is_read    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notification_user_created ON notification(user_id, created_at DESC);

-- 审核任务表
CREATE TABLE IF NOT EXISTS audit_task (
    id              BIGSERIAL PRIMARY KEY,
    target_type     VARCHAR(20) NOT NULL,
    target_id       BIGINT NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    risk_score      DECIMAL(5,2),
    ai_result       JSONB,
    reviewer_id     BIGINT REFERENCES cc_user(id),
    review_comment  TEXT,
    queue_level     VARCHAR(20),
    reviewed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_task_status_created ON audit_task(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_task_reviewed ON audit_task(reviewed_at) WHERE reviewed_at IS NOT NULL;

-- 处罚表
CREATE TABLE IF NOT EXISTS penalty (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES cc_user(id),
    type        VARCHAR(20) NOT NULL,
    reason      TEXT NOT NULL,
    operator_id BIGINT REFERENCES cc_user(id),
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 配置历史表
CREATE TABLE IF NOT EXISTS config_history (
    id          BIGSERIAL PRIMARY KEY,
    config_key  VARCHAR(100) NOT NULL,
    config      JSONB NOT NULL,
    version     INT NOT NULL,
    operator    BIGINT REFERENCES cc_user(id),
    comment     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_config_history_key_version UNIQUE(config_key, version)
);

-- AB测试报告表
CREATE TABLE IF NOT EXISTS ab_test_reports (
    id              BIGSERIAL PRIMARY KEY,
    experiment_id   VARCHAR(64) NOT NULL UNIQUE,
    winner_group    VARCHAR(64),
    p_value         FLOAT,
    sr_pass         BOOLEAN,
    sr_expected     FLOAT,
    sr_actual       FLOAT,
    recommendation  TEXT,
    created_at      TIMESTAMP NOT NULL DEFAULT NOW()
);

-- 模型注册表
CREATE TABLE IF NOT EXISTS model_registry (
    id              BIGSERIAL PRIMARY KEY,
    model_name      VARCHAR(50) NOT NULL,
    version         VARCHAR(20) NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    metrics         JSONB,
    artifact_path   VARCHAR(500) NOT NULL,
    training_job_id BIGINT,
    deployed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(model_name, version)
);

-- 训练任务表
CREATE TABLE IF NOT EXISTS training_job (
    id              BIGSERIAL PRIMARY KEY,
    model_name      VARCHAR(50) NOT NULL,
    model_version   VARCHAR(20),
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    trigger_type    VARCHAR(20) NOT NULL,
    config          JSONB,
    sample_date     DATE NOT NULL,
    metrics         JSONB,
    model_path      VARCHAR(500),
    started_at      TIMESTAMPTZ,
    finished_at     TIMESTAMPTZ,
    error_message   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 用户行为事件表 (支持多目标排序: watch_time / dwell_time / click / like / collect / comment / share)
CREATE TABLE IF NOT EXISTS behavior_event (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL REFERENCES cc_user(id),
    note_id       BIGINT NOT NULL REFERENCES note(id),
    event_type    VARCHAR(20) NOT NULL,
    scene         VARCHAR(20) NOT NULL DEFAULT 'FEED',
    request_id    VARCHAR(64),
    position      INT,
    watch_time    INT DEFAULT 0,
    dwell_time    INT DEFAULT 0,
    device_id     VARCHAR(64),
    timestamp     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    event_id      VARCHAR(64)
);
CREATE INDEX IF NOT EXISTS idx_behavior_user ON behavior_event(user_id);
CREATE INDEX IF NOT EXISTS idx_behavior_note ON behavior_event(note_id);
CREATE INDEX IF NOT EXISTS idx_behavior_type ON behavior_event(event_type);
CREATE INDEX IF NOT EXISTS idx_behavior_time ON behavior_event(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_behavior_scene ON behavior_event(scene);
CREATE INDEX IF NOT EXISTS idx_behavior_user_time ON behavior_event(user_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_behavior_note_type_time ON behavior_event(note_id, event_type, timestamp DESC);
-- 客户端行为幂等键：NULL 互不相等，Kafka 投影行与历史行不受约束影响。
CREATE UNIQUE INDEX IF NOT EXISTS uq_behavior_event_user_event ON behavior_event(user_id, event_id);
CREATE INDEX IF NOT EXISTS idx_behavior_event_client_time ON behavior_event(event_type, timestamp) WHERE event_id IS NOT NULL;

-- 搜索查询日志表
CREATE TABLE IF NOT EXISTS search_query (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT REFERENCES cc_user(id),
    query_text    VARCHAR(500) NOT NULL,
    query_source  VARCHAR(20) NOT NULL DEFAULT 'SEARCH',
    result_count  INT DEFAULT 0,
    clicked_note  BIGINT REFERENCES note(id),
    session_id    VARCHAR(64),
    timestamp     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_search_user ON search_query(user_id);
CREATE INDEX IF NOT EXISTS idx_search_text ON search_query(query_text);
CREATE INDEX IF NOT EXISTS idx_search_time ON search_query(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_search_user_time ON search_query(user_id, timestamp DESC);

-- 笔记向量嵌入表 (向量召回)
CREATE TABLE IF NOT EXISTS note_embedding (
    note_id       BIGINT NOT NULL CONSTRAINT fk_note_embedding_note REFERENCES note(id) ON DELETE CASCADE,
    model_name    VARCHAR(50) NOT NULL,
    model_version VARCHAR(20) NOT NULL,
    embedding     VECTOR(128) NOT NULL,
    dim           INT NOT NULL DEFAULT 128,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (note_id, model_name),
    CONSTRAINT chk_note_embedding_dim CHECK (dim = 128 AND vector_dims(embedding) = dim)
);
CREATE INDEX IF NOT EXISTS idx_embedding_model ON note_embedding(model_name);
CREATE INDEX IF NOT EXISTS idx_note_embedding_model_version ON note_embedding(model_name, model_version);
CREATE INDEX IF NOT EXISTS idx_note_embedding_cosine
    ON note_embedding USING hnsw (embedding vector_cosine_ops);

-- 用户向量嵌入表 (向量召回)
CREATE TABLE IF NOT EXISTS user_embedding (
    user_id       BIGINT NOT NULL CONSTRAINT fk_user_embedding_user REFERENCES cc_user(id) ON DELETE CASCADE,
    model_name    VARCHAR(50) NOT NULL,
    model_version VARCHAR(20) NOT NULL,
    embedding     VECTOR(128) NOT NULL,
    dim           INT NOT NULL DEFAULT 128,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, model_name),
    CONSTRAINT chk_user_embedding_dim CHECK (dim = 128 AND vector_dims(embedding) = dim)
);
CREATE INDEX IF NOT EXISTS idx_user_embedding_model ON user_embedding(model_name, model_version);

-- ============================================================
-- P0 - 必须（代码已在用）
-- ============================================================

-- 用户反馈表（不感兴趣/拉黑作者/屏蔽分类）
CREATE TABLE IF NOT EXISTS user_feedback (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES cc_user(id),
    target_type VARCHAR(20) NOT NULL,
    target_id   BIGINT NOT NULL,
    reason      VARCHAR(100),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_feedback_user ON user_feedback(user_id);
CREATE INDEX IF NOT EXISTS idx_feedback_target ON user_feedback(target_type, target_id);

-- behavior_event 增加分类和作者字段
ALTER TABLE behavior_event ADD COLUMN IF NOT EXISTS category_id BIGINT;
ALTER TABLE behavior_event ADD COLUMN IF NOT EXISTS author_id BIGINT;
CREATE INDEX IF NOT EXISTS idx_behavior_category_time ON behavior_event(category_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_behavior_author_time ON behavior_event(author_id, timestamp DESC);

-- cc_user 冗余统计字段
ALTER TABLE cc_user ADD COLUMN IF NOT EXISTS follower_count  INT DEFAULT 0;
ALTER TABLE cc_user ADD COLUMN IF NOT EXISTS following_count INT DEFAULT 0;
ALTER TABLE cc_user ADD COLUMN IF NOT EXISTS like_count      INT DEFAULT 0;

-- note 冗余统计字段 + 地址名称
ALTER TABLE note ADD COLUMN IF NOT EXISTS view_count    INT DEFAULT 0;
ALTER TABLE note ADD COLUMN IF NOT EXISTS like_count    INT DEFAULT 0;
ALTER TABLE note ADD COLUMN IF NOT EXISTS comment_count INT DEFAULT 0;
ALTER TABLE note ADD COLUMN IF NOT EXISTS collect_count INT DEFAULT 0;
ALTER TABLE note ADD COLUMN IF NOT EXISTS share_count   INT DEFAULT 0;
ALTER TABLE note ADD COLUMN IF NOT EXISTS location_name VARCHAR(200);

-- ============================================================
-- P1 - 核心功能
-- ============================================================

-- 分享记录表
CREATE TABLE IF NOT EXISTS user_share (
    user_id      BIGINT NOT NULL REFERENCES cc_user(id),
    note_id      BIGINT NOT NULL REFERENCES note(id),
    share_target VARCHAR(20) NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, note_id, created_at)
);

-- 话题表
CREATE TABLE IF NOT EXISTS topic (
    id          BIGSERIAL PRIMARY KEY,
    name        VARCHAR(100) NOT NULL UNIQUE,
    description TEXT,
    cover_url   VARCHAR(500),
    note_count  INT DEFAULT 0,
    view_count  INT DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 笔记-话题关联表
CREATE TABLE IF NOT EXISTS note_topic (
    note_id  BIGINT NOT NULL REFERENCES note(id),
    topic_id BIGINT NOT NULL REFERENCES topic(id),
    PRIMARY KEY (note_id, topic_id)
);

-- 收藏夹表
CREATE TABLE IF NOT EXISTS favorite_folder (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES cc_user(id),
    name        VARCHAR(50) NOT NULL,
    description TEXT,
    cover_url   VARCHAR(500),
    note_count  INT DEFAULT 0,
    is_public   BOOLEAN DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_folder_user ON favorite_folder(user_id);

-- user_favorite 增加 folder_id（默认0=默认收藏夹）
ALTER TABLE user_favorite ADD COLUMN IF NOT EXISTS folder_id BIGINT DEFAULT 0;

-- ============================================================
-- P2 - 可选功能
-- ============================================================

-- 私信表
CREATE TABLE IF NOT EXISTS user_message (
    id              BIGSERIAL PRIMARY KEY,
    sender_id       BIGINT NOT NULL REFERENCES cc_user(id),
    receiver_id     BIGINT NOT NULL REFERENCES cc_user(id),
    content         TEXT NOT NULL,
    related_note_id BIGINT REFERENCES note(id),
    is_read         BOOLEAN DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_message_sender ON user_message(sender_id);
CREATE INDEX IF NOT EXISTS idx_message_receiver ON user_message(receiver_id);

-- 用户兴趣标签表（持久化 Redis 里的兴趣分数）
CREATE TABLE IF NOT EXISTS user_interest_tag (
    user_id    BIGINT NOT NULL REFERENCES cc_user(id),
    tag        VARCHAR(50) NOT NULL,
    score      DOUBLE PRECISION NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, tag)
);

-- 笔记举报表
CREATE TABLE IF NOT EXISTS note_report (
    id           BIGSERIAL PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES cc_user(id),
    note_id      BIGINT NOT NULL REFERENCES note(id),
    reason       VARCHAR(50) NOT NULL,
    description  TEXT,
    status       VARCHAR(20) DEFAULT 'PENDING',
    processed_by BIGINT REFERENCES cc_user(id),
    processed_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_report_note ON note_report(note_id);
CREATE INDEX IF NOT EXISTS idx_report_status ON note_report(status);

-- 协同过滤相似笔记表
CREATE TABLE IF NOT EXISTS note_similarity (
    note_id         BIGINT NOT NULL REFERENCES note(id),
    similar_note_id BIGINT NOT NULL REFERENCES note(id),
    similarity      DOUBLE PRECISION NOT NULL,
    model_name      VARCHAR(50) NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (note_id, similar_note_id, model_name)
);
CREATE INDEX IF NOT EXISTS idx_similarity_model ON note_similarity(model_name);

-- 外键引用侧索引，与 Flyway V3 保持一致。
CREATE INDEX IF NOT EXISTS idx_category_parent ON category(parent_id);
CREATE INDEX IF NOT EXISTS idx_comment_user ON comment(user_id);
CREATE INDEX IF NOT EXISTS idx_comment_parent ON comment(parent_id);
CREATE INDEX IF NOT EXISTS idx_notification_note ON notification(note_id);
CREATE INDEX IF NOT EXISTS idx_audit_task_reviewer ON audit_task(reviewer_id);
CREATE INDEX IF NOT EXISTS idx_penalty_user ON penalty(user_id);
CREATE INDEX IF NOT EXISTS idx_penalty_operator ON penalty(operator_id);
CREATE INDEX IF NOT EXISTS idx_config_history_operator ON config_history(operator);
CREATE INDEX IF NOT EXISTS idx_search_clicked_note ON search_query(clicked_note);
CREATE INDEX IF NOT EXISTS idx_message_related_note ON user_message(related_note_id);
CREATE INDEX IF NOT EXISTS idx_report_user ON note_report(user_id);
CREATE INDEX IF NOT EXISTS idx_report_processed_by ON note_report(processed_by);

-- Feed 曝光事实表，与迁移 V5/V6 保持一致（新库直建 schema，旧库走迁移）。
-- source 区分两类事实：PAGE=服务端返回页面的候选曝光，CLIENT=客户端可视区确认曝光。
CREATE TABLE IF NOT EXISTS feed_exposure (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT NOT NULL,
    session_id    VARCHAR(64) NOT NULL,
    note_id       BIGINT NOT NULL,
    position      INT NOT NULL DEFAULT 0,
    experiment    VARCHAR(64) NOT NULL DEFAULT '',
    bucket        VARCHAR(32) NOT NULL DEFAULT 'control',
    exposed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    event_id      VARCHAR(64),
    source        VARCHAR(16) NOT NULL DEFAULT 'PAGE',
    dwell_ms      INT NOT NULL DEFAULT 0,
    visible_ratio DOUBLE PRECISION,
    policy_version VARCHAR(64) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_feed_exposure_user_time ON feed_exposure(user_id, exposed_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_exposure_exp_bucket_time ON feed_exposure(experiment, bucket, exposed_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_exposure_note_time ON feed_exposure(note_id, exposed_at DESC);
-- 幂等键：唯一索引把 NULL 视为互不相等，PAGE 行（event_id IS NULL）可无限多行。
CREATE UNIQUE INDEX IF NOT EXISTS uq_feed_exposure_user_event ON feed_exposure(user_id, event_id);
CREATE INDEX IF NOT EXISTS idx_feed_exposure_client_time ON feed_exposure(user_id, exposed_at DESC) WHERE source = 'CLIENT';
CREATE INDEX IF NOT EXISTS idx_feed_exposure_client_policy_time ON feed_exposure(policy_version, exposed_at DESC) WHERE source = 'CLIENT';

-- 事务性 outbox，与迁移 V9 保持一致（新库直建 schema，旧库走迁移）。
-- 业务事务内落一行待投递事件，relay 后台搬到 Kafka：进程在「提交后、投递前」崩溃时
-- 事件不会丢，重启后继续投递，因此不再依赖 fire-and-forget 的尽力投递。
CREATE TABLE IF NOT EXISTS search_outbox (
    id           BIGSERIAL PRIMARY KEY,
    topic        VARCHAR(64) NOT NULL,
    message_key  VARCHAR(64) NOT NULL,
    aggregate_id BIGINT NOT NULL,
    payload      JSONB NOT NULL,
    status       VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    attempts     INT NOT NULL DEFAULT 0,
    available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ,
    last_error   TEXT
);
ALTER TABLE search_outbox DROP CONSTRAINT IF EXISTS search_outbox_status_check;
ALTER TABLE search_outbox ADD CONSTRAINT search_outbox_status_check
    CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED'));
CREATE INDEX IF NOT EXISTS idx_search_outbox_pending
    ON search_outbox (available_at, id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_search_outbox_aggregate
    ON search_outbox (aggregate_id, id DESC);
