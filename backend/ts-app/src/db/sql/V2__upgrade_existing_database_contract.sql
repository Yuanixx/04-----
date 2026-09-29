-- Upgrade databases that were previously created by Hibernate ddl-auto or an
-- older schema.sql. PostgreSQL Flyway migrations are transactional: any failed
-- preflight or DDL statement prevents the application from starting and rolls
-- this whole version back.

DO $preflight$
DECLARE
    dirty_count BIGINT;
BEGIN
    SELECT COUNT(*) INTO dirty_count
    FROM cc_user
    WHERE nickname IS NULL OR password IS NULL OR role IS NULL OR status IS NULL
       OR created_at IS NULL OR updated_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: cc_user has % rows with NULL required entity fields', dirty_count
            USING HINT = 'Repair or remove these rows before restarting the application.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note
    WHERE user_id IS NULL OR title IS NULL OR visibility IS NULL OR status IS NULL
       OR created_at IS NULL OR updated_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note has % rows with NULL required entity fields', dirty_count
            USING HINT = 'Populate user_id/title/visibility/status/timestamps before retrying Flyway.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note_image
    WHERE note_id IS NULL OR url IS NULL OR sort_order IS NULL OR status IS NULL OR created_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note_image has % rows with NULL required fields', dirty_count
            USING HINT = 'Repair or delete incomplete image rows before retrying Flyway.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM comment
    WHERE note_id IS NULL OR user_id IS NULL OR content IS NULL OR status IS NULL
       OR created_at IS NULL OR updated_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: comment has % rows with NULL required fields', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count FROM user_like
    WHERE user_id IS NULL OR note_id IS NULL OR created_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: user_like has % incomplete rows', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count FROM follow
    WHERE follower_id IS NULL OR followee_id IS NULL OR created_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: follow has % incomplete rows', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count FROM follow WHERE follower_id = followee_id;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: follow has % self-follow rows', dirty_count
            USING HINT = 'Delete self-follow rows before retrying; V2 installs chk_follow_not_self.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note n LEFT JOIN cc_user u ON u.id = n.user_id
    WHERE u.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note has % orphan user references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note_image i LEFT JOIN note n ON n.id = i.note_id
    WHERE n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note_image has % orphan note references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note_tag t LEFT JOIN note n ON n.id = t.note_id
    WHERE n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note_tag has % orphan note references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM user_like l
    LEFT JOIN cc_user u ON u.id = l.user_id
    LEFT JOIN note n ON n.id = l.note_id
    WHERE u.id IS NULL OR n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: user_like has % orphan relationships', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM user_favorite f
    LEFT JOIN cc_user u ON u.id = f.user_id
    LEFT JOIN note n ON n.id = f.note_id
    WHERE u.id IS NULL OR n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: user_favorite has % orphan relationships', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM comment c
    LEFT JOIN cc_user u ON u.id = c.user_id
    LEFT JOIN note n ON n.id = c.note_id
    WHERE u.id IS NULL OR n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: comment has % orphan user/note references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM comment c LEFT JOIN comment parent ON parent.id = c.parent_id
    WHERE c.parent_id IS NOT NULL AND parent.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: comment has % orphan parent references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM comment c LEFT JOIN comment root ON root.id = c.root_id
    WHERE c.root_id IS NOT NULL AND root.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: comment has % orphan root references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM follow f
    LEFT JOIN cc_user follower ON follower.id = f.follower_id
    LEFT JOIN cc_user followee ON followee.id = f.followee_id
    WHERE follower.id IS NULL OR followee.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: follow has % orphan relationships', dirty_count;
    END IF;

    SELECT COALESCE(SUM(duplicate_count - 1), 0) INTO dirty_count
    FROM (
        SELECT COUNT(*) AS duplicate_count
        FROM config_history
        GROUP BY config_key, version
        HAVING COUNT(*) > 1
    ) duplicates;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: config_history has % duplicate (config_key, version) rows', dirty_count
            USING HINT = 'Keep one canonical row per key/version before retrying; V2 adds a unique constraint.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM config_history
    WHERE config_key IS NULL OR config IS NULL OR version IS NULL OR created_at IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: config_history has % rows with NULL required fields', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note_embedding ne LEFT JOIN note n ON n.id = ne.note_id
    WHERE n.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note_embedding has % orphan note references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM note_embedding
    WHERE model_name IS NULL OR model_version IS NULL OR embedding IS NULL
       OR dim IS DISTINCT FROM 128
       OR (embedding IS NOT NULL AND vector_dims(embedding) <> 128);
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: note_embedding has % rows that violate the 128-dimensional contract', dirty_count
            USING HINT = 'Regenerate 128D embeddings (or truncate this derived table) before retrying Flyway.';
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM user_embedding ue LEFT JOIN cc_user u ON u.id = ue.user_id
    WHERE u.id IS NULL;
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: user_embedding has % orphan user references', dirty_count;
    END IF;

    SELECT COUNT(*) INTO dirty_count
    FROM user_embedding
    WHERE model_name IS NULL OR model_version IS NULL OR embedding IS NULL
       OR dim IS DISTINCT FROM 128
       OR (embedding IS NOT NULL AND vector_dims(embedding) <> 128);
    IF dirty_count > 0 THEN
        RAISE EXCEPTION 'V2 preflight failed: user_embedding has % rows that violate the 128-dimensional contract', dirty_count
            USING HINT = 'Regenerate 128D embeddings (or truncate this derived table) before retrying Flyway.';
    END IF;
END
$preflight$;

-- Match the nullability declared by the JPA entities and the fresh schema.
ALTER TABLE cc_user
    ALTER COLUMN bio SET DEFAULT '',
    ALTER COLUMN gender SET DEFAULT 'UNKNOWN',
    ALTER COLUMN role SET DEFAULT 'USER',
    ALTER COLUMN status SET DEFAULT 'ACTIVE',
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN updated_at SET DEFAULT NOW(),
    ALTER COLUMN nickname SET NOT NULL,
    ALTER COLUMN password SET NOT NULL,
    ALTER COLUMN role SET NOT NULL,
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL,
    ALTER COLUMN updated_at SET NOT NULL;

ALTER TABLE note
    ALTER COLUMN visibility SET DEFAULT 'PUBLIC',
    ALTER COLUMN status SET DEFAULT 'PENDING',
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN updated_at SET DEFAULT NOW(),
    ALTER COLUMN user_id SET NOT NULL,
    ALTER COLUMN title SET NOT NULL,
    ALTER COLUMN visibility SET NOT NULL,
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL,
    ALTER COLUMN updated_at SET NOT NULL;

ALTER TABLE note_image
    ALTER COLUMN sort_order SET DEFAULT 0,
    ALTER COLUMN status SET DEFAULT 'UPLOADED',
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN note_id SET NOT NULL,
    ALTER COLUMN url SET NOT NULL,
    ALTER COLUMN sort_order SET NOT NULL,
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL;

ALTER TABLE comment
    ALTER COLUMN status SET DEFAULT 'VISIBLE',
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN updated_at SET DEFAULT NOW(),
    ALTER COLUMN note_id SET NOT NULL,
    ALTER COLUMN user_id SET NOT NULL,
    ALTER COLUMN content SET NOT NULL,
    ALTER COLUMN status SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL,
    ALTER COLUMN updated_at SET NOT NULL;

ALTER TABLE user_like
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE follow
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE config_history
    ALTER COLUMN created_at SET DEFAULT NOW(),
    ALTER COLUMN config_key SET NOT NULL,
    ALTER COLUMN config SET NOT NULL,
    ALTER COLUMN version SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL;

-- A zero-row vector(64) legacy table is safe to convert. Non-empty wrong-sized
-- vectors were rejected above so the conversion never hides data loss.
ALTER TABLE note_embedding
    ALTER COLUMN embedding TYPE vector(128) USING embedding::vector(128),
    ALTER COLUMN embedding SET NOT NULL,
    ALTER COLUMN dim SET DEFAULT 128,
    ALTER COLUMN dim SET NOT NULL,
    ALTER COLUMN created_at SET DEFAULT NOW();

ALTER TABLE user_embedding
    ALTER COLUMN embedding TYPE vector(128) USING embedding::vector(128),
    ALTER COLUMN embedding SET NOT NULL,
    ALTER COLUMN dim SET DEFAULT 128,
    ALTER COLUMN dim SET NOT NULL,
    ALTER COLUMN created_at SET DEFAULT NOW();

-- Remove constraint names emitted by older schema.sql revisions before adding
-- the stable contract names used by fresh databases and verification tooling.
ALTER TABLE note DROP CONSTRAINT IF EXISTS note_user_id_fkey;
ALTER TABLE note_image DROP CONSTRAINT IF EXISTS note_image_note_id_fkey;
ALTER TABLE note_tag DROP CONSTRAINT IF EXISTS note_tag_note_id_fkey;
ALTER TABLE comment DROP CONSTRAINT IF EXISTS comment_note_id_fkey;
ALTER TABLE comment DROP CONSTRAINT IF EXISTS comment_user_id_fkey;
ALTER TABLE comment DROP CONSTRAINT IF EXISTS comment_parent_id_fkey;
ALTER TABLE comment DROP CONSTRAINT IF EXISTS comment_root_id_fkey;
ALTER TABLE note_embedding DROP CONSTRAINT IF EXISTS note_embedding_note_id_fkey;
ALTER TABLE user_embedding DROP CONSTRAINT IF EXISTS user_embedding_user_id_fkey;

DO $constraints$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'note'::regclass AND conname = 'fk_note_user') THEN
        ALTER TABLE note ADD CONSTRAINT fk_note_user FOREIGN KEY (user_id) REFERENCES cc_user(id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'note_image'::regclass AND conname = 'fk_note_image_note') THEN
        ALTER TABLE note_image ADD CONSTRAINT fk_note_image_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'note_tag'::regclass AND conname = 'fk_note_tag_note') THEN
        ALTER TABLE note_tag ADD CONSTRAINT fk_note_tag_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_like'::regclass AND conname = 'fk_user_like_user') THEN
        ALTER TABLE user_like ADD CONSTRAINT fk_user_like_user FOREIGN KEY (user_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_like'::regclass AND conname = 'fk_user_like_note') THEN
        ALTER TABLE user_like ADD CONSTRAINT fk_user_like_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_favorite'::regclass AND conname = 'fk_user_favorite_user') THEN
        ALTER TABLE user_favorite ADD CONSTRAINT fk_user_favorite_user FOREIGN KEY (user_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_favorite'::regclass AND conname = 'fk_user_favorite_note') THEN
        ALTER TABLE user_favorite ADD CONSTRAINT fk_user_favorite_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'comment'::regclass AND conname = 'fk_comment_note') THEN
        ALTER TABLE comment ADD CONSTRAINT fk_comment_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'comment'::regclass AND conname = 'fk_comment_user') THEN
        ALTER TABLE comment ADD CONSTRAINT fk_comment_user FOREIGN KEY (user_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'comment'::regclass AND conname = 'fk_comment_parent') THEN
        ALTER TABLE comment ADD CONSTRAINT fk_comment_parent FOREIGN KEY (parent_id) REFERENCES comment(id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'comment'::regclass AND conname = 'fk_comment_root') THEN
        ALTER TABLE comment ADD CONSTRAINT fk_comment_root FOREIGN KEY (root_id) REFERENCES comment(id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'follow'::regclass AND conname = 'fk_follow_follower') THEN
        ALTER TABLE follow ADD CONSTRAINT fk_follow_follower FOREIGN KEY (follower_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'follow'::regclass AND conname = 'fk_follow_followee') THEN
        ALTER TABLE follow ADD CONSTRAINT fk_follow_followee FOREIGN KEY (followee_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'follow'::regclass AND conname = 'chk_follow_not_self') THEN
        ALTER TABLE follow ADD CONSTRAINT chk_follow_not_self CHECK (follower_id <> followee_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'note_embedding'::regclass AND conname = 'fk_note_embedding_note') THEN
        ALTER TABLE note_embedding ADD CONSTRAINT fk_note_embedding_note FOREIGN KEY (note_id) REFERENCES note(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'note_embedding'::regclass AND conname = 'chk_note_embedding_dim') THEN
        ALTER TABLE note_embedding ADD CONSTRAINT chk_note_embedding_dim
            CHECK (dim = 128 AND vector_dims(embedding) = dim);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_embedding'::regclass AND conname = 'fk_user_embedding_user') THEN
        ALTER TABLE user_embedding ADD CONSTRAINT fk_user_embedding_user FOREIGN KEY (user_id) REFERENCES cc_user(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_embedding'::regclass AND conname = 'chk_user_embedding_dim') THEN
        ALTER TABLE user_embedding ADD CONSTRAINT chk_user_embedding_dim
            CHECK (dim = 128 AND vector_dims(embedding) = dim);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'config_history'::regclass AND conname = 'uq_config_history_key_version') THEN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'config_history'::regclass AND conname = 'config_history_config_key_version_key') THEN
            ALTER TABLE config_history RENAME CONSTRAINT config_history_config_key_version_key TO uq_config_history_key_version;
        ELSE
            ALTER TABLE config_history ADD CONSTRAINT uq_config_history_key_version UNIQUE (config_key, version);
        END IF;
    END IF;
END
$constraints$;

-- Query-path indexes missing from the early Hibernate-created databases.
CREATE INDEX IF NOT EXISTS idx_note_user_created ON note(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_note_status_created ON note(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_note_image_feed ON note_image(note_id, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_note_tag_tag_note ON note_tag(tag, note_id);
CREATE INDEX IF NOT EXISTS idx_user_like_note_user ON user_like(note_id, user_id);
CREATE INDEX IF NOT EXISTS idx_comment_note_status_created ON comment(note_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comment_root_status_created ON comment(root_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_follow_followee_follower ON follow(followee_id, follower_id);
CREATE INDEX IF NOT EXISTS idx_follow_followee_created ON follow(followee_id, created_at DESC, follower_id);
CREATE INDEX IF NOT EXISTS idx_follow_follower_created ON follow(follower_id, created_at DESC, followee_id);
CREATE INDEX IF NOT EXISTS idx_audit_task_status_created ON audit_task(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_task_reviewed ON audit_task(reviewed_at) WHERE reviewed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_behavior_user_time ON behavior_event(user_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_behavior_note_type_time ON behavior_event(note_id, event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_note_embedding_model_version ON note_embedding(model_name, model_version);
CREATE INDEX IF NOT EXISTS idx_user_embedding_model ON user_embedding(model_name, model_version);
CREATE INDEX IF NOT EXISTS idx_note_embedding_cosine
    ON note_embedding USING hnsw (embedding vector_cosine_ops);
