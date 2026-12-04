-- V7：给曝光事实补策略号，回答「这一页由哪套召回空间 + 排序契约产生」。
--
-- 背景：V6 之后能区分「服务端返回」与「客户端看见」，但仍无法区分「哪一版策略」。
-- 模型/契约升级后，旧曝光行若不带策略号，离线混算会把不同候选集与排序口径的样本
-- 当成同一分布，A/B 与反事实评估同时失真。
--
-- 值格式：`<召回空间 model@version>|<排序策略>`，如 `two-tower-v1@1|coarse-v1+fine-v2`。
-- 由后端在会话快照构建时解析并写入会话 hash，曝光行按会话读取；客户端不可自报。
-- 空串表示历史行或会话已过期（无法再解析策略）。
ALTER TABLE feed_exposure
    ADD COLUMN IF NOT EXISTS policy_version VARCHAR(64) NOT NULL DEFAULT '';

COMMENT ON COLUMN feed_exposure.policy_version IS '生成该页的推荐策略号：<召回空间 model@version>|<排序策略>，如 two-tower-v1@1|coarse-v1+fine-v2；空串=历史行或会话已过期';

-- 离线按策略分组：只对真实曝光建部分索引，避免把 PAGE 候选行读进分析热路径。
CREATE INDEX IF NOT EXISTS idx_feed_exposure_client_policy_time
    ON feed_exposure(policy_version, exposed_at DESC)
    WHERE source = 'CLIENT';
