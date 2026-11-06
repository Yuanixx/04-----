\set ON_ERROR_STOP on

-- 运行方式：
-- docker compose exec -T postgres psql -U recsys -d recsys -f /opt/recsys/verify-db-contract.sql

-- 该脚本是只读契约检查加临时事务验证：先核对 pgvector、表、约束、索引及 Flyway V1-V3，
-- 再插入最小用户/笔记/128 维 embedding，验证余弦检索、自关注和配置版本唯一性。
-- 末尾 ROLLBACK 保证幂等，不留下测试行；ON_ERROR_STOP 使任一缺失立即以非零退出码失败。

BEGIN;

DO $contract$
DECLARE
    required_table TEXT;
    required_constraint TEXT;
    required_index TEXT;
    flyway_complete BOOLEAN;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        RAISE EXCEPTION 'database contract: vector extension is missing';
    END IF;

    FOREACH required_table IN ARRAY ARRAY[
        'cc_user', 'note', 'note_image', 'note_tag', 'user_like', 'follow',
        'comment', 'audit_task', 'config_history', 'behavior_event',
        'note_embedding', 'user_embedding'
    ] LOOP
        IF to_regclass('public.' || required_table) IS NULL THEN
            RAISE EXCEPTION 'database contract: table % is missing', required_table;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'note_tag'
          AND a.attname = 'tag'
          AND NOT a.attisdropped
    ) THEN
        RAISE EXCEPTION 'database contract: note_tag.tag is missing';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('note_embedding', 'user_embedding')
          AND a.attname = 'embedding'
          AND format_type(a.atttypid, a.atttypmod) = 'vector(128)'
          AND a.attnotnull
        GROUP BY a.attname
        HAVING COUNT(*) = 2
    ) THEN
        RAISE EXCEPTION 'database contract: embedding columns must be NOT NULL vector(128)';
    END IF;

    FOREACH required_constraint IN ARRAY ARRAY[
        'fk_note_user', 'fk_note_image_note', 'fk_note_tag_note',
        'fk_user_like_user', 'fk_user_like_note',
        'fk_follow_follower', 'fk_follow_followee', 'chk_follow_not_self',
        'chk_note_embedding_dim', 'chk_user_embedding_dim',
        'uq_config_history_key_version'
    ] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = required_constraint) THEN
            RAISE EXCEPTION 'database contract: constraint % is missing', required_constraint;
        END IF;
    END LOOP;

    IF to_regclass('public.idx_note_status_created') IS NULL
       OR to_regclass('public.idx_user_like_note_user') IS NULL
       OR to_regclass('public.idx_follow_followee_follower') IS NULL
       OR to_regclass('public.idx_follow_followee_created') IS NULL
       OR to_regclass('public.idx_follow_follower_created') IS NULL
       OR to_regclass('public.idx_comment_note_status_created') IS NULL
       OR to_regclass('public.idx_note_embedding_model_version') IS NULL
       OR to_regclass('public.idx_note_embedding_cosine') IS NULL THEN
        RAISE EXCEPTION 'database contract: one or more critical indexes are missing';
    END IF;

    FOREACH required_index IN ARRAY ARRAY[
        'idx_category_parent', 'idx_comment_user', 'idx_comment_parent',
        'idx_notification_note', 'idx_audit_task_reviewer',
        'idx_penalty_user', 'idx_penalty_operator', 'idx_config_history_operator',
        'idx_search_clicked_note', 'idx_message_related_note',
        'idx_report_user', 'idx_report_processed_by'
    ] LOOP
        IF to_regclass('public.' || required_index) IS NULL THEN
            RAISE EXCEPTION 'database contract: foreign-key index % is missing', required_index;
        END IF;
    END LOOP;

    FOREACH required_index IN ARRAY ARRAY[
        'idx_user_created', 'idx_user_status_created',
        'idx_user_role_created', 'idx_search_user_time'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_class c
            JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.relname = required_index AND i.indisvalid
        ) THEN
            RAISE EXCEPTION 'database contract: user-management index % is missing or invalid', required_index;
        END IF;
    END LOOP;

    IF to_regclass('public.flyway_schema_history') IS NULL THEN
        RAISE EXCEPTION 'database contract: flyway_schema_history is missing';
    END IF;

    EXECUTE $query$
        SELECT COUNT(*) = 4
        FROM flyway_schema_history
        WHERE version IN ('1', '2', '3', '4') AND success
    $query$ INTO flyway_complete;
    IF NOT flyway_complete THEN
        RAISE EXCEPTION 'database contract: Flyway V1/V2/V3/V4 history is incomplete';
    END IF;
END
$contract$;

INSERT INTO cc_user (nickname, email, password)
VALUES ('db-contract-user', 'db-contract-user@example.invalid', 'not-a-real-hash')
RETURNING id AS contract_user_id \gset

INSERT INTO cc_user (nickname, email, password)
VALUES ('db-contract-author', 'db-contract-author@example.invalid', 'not-a-real-hash')
RETURNING id AS contract_author_id \gset

INSERT INTO note (user_id, title, content, status)
VALUES (:contract_author_id, 'database contract note', 'temporary verification row', 'APPROVED')
RETURNING id AS contract_note_id \gset

INSERT INTO note_embedding (note_id, model_name, model_version, embedding, dim)
VALUES (
    :contract_note_id,
    'db_contract',
    '1.0',
    array_fill(1::real, ARRAY[128])::vector,
    128
);

INSERT INTO user_embedding (user_id, model_name, model_version, embedding, dim)
VALUES (
    :contract_user_id,
    'db_contract',
    '1.0',
    array_fill(1::real, ARRAY[128])::vector,
    128
);

DO $contract$
DECLARE
    verified_user_id BIGINT := (
        SELECT id FROM cc_user WHERE email = 'db-contract-user@example.invalid'
    );
BEGIN
    IF (
        SELECT COUNT(*)
        FROM (
            SELECT ne.note_id
            FROM note_embedding ne
            JOIN user_embedding ue
              ON ue.model_name = ne.model_name
             AND ue.model_version = ne.model_version
            WHERE ue.user_id = verified_user_id
            ORDER BY ne.embedding <=> ue.embedding
            LIMIT 1
        ) matches
    ) <> 1 THEN
        RAISE EXCEPTION 'database contract: pgvector cosine query returned no result';
    END IF;

    BEGIN
        INSERT INTO follow (follower_id, followee_id)
        VALUES (verified_user_id, verified_user_id);
        RAISE EXCEPTION 'database contract: self-follow constraint did not reject the row';
    EXCEPTION
        WHEN check_violation THEN NULL;
    END;

    INSERT INTO config_history (config_key, config, version)
    VALUES ('db.contract', '{}'::jsonb, 1);
    BEGIN
        INSERT INTO config_history (config_key, config, version)
        VALUES ('db.contract', '{"duplicate":true}'::jsonb, 1);
        RAISE EXCEPTION 'database contract: duplicate config version was accepted';
    EXCEPTION
        WHEN unique_violation THEN NULL;
    END;
END
$contract$;

ROLLBACK;

\echo 'database contract verified'
