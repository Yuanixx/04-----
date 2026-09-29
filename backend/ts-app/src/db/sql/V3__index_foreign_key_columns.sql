-- PostgreSQL does not create indexes for the referencing side of a foreign key.
-- These columns participate in deletes, moderation lookups and relationship joins;
-- leaving them unindexed forces full child-table scans and can hold parent locks
-- much longer as the data set grows.

CREATE INDEX IF NOT EXISTS idx_category_parent
    ON category(parent_id);
CREATE INDEX IF NOT EXISTS idx_comment_user
    ON comment(user_id);
CREATE INDEX IF NOT EXISTS idx_comment_parent
    ON comment(parent_id);
CREATE INDEX IF NOT EXISTS idx_notification_note
    ON notification(note_id);
CREATE INDEX IF NOT EXISTS idx_audit_task_reviewer
    ON audit_task(reviewer_id);
CREATE INDEX IF NOT EXISTS idx_penalty_user
    ON penalty(user_id);
CREATE INDEX IF NOT EXISTS idx_penalty_operator
    ON penalty(operator_id);
CREATE INDEX IF NOT EXISTS idx_config_history_operator
    ON config_history(operator);
CREATE INDEX IF NOT EXISTS idx_search_clicked_note
    ON search_query(clicked_note);
CREATE INDEX IF NOT EXISTS idx_message_related_note
    ON user_message(related_note_id);
CREATE INDEX IF NOT EXISTS idx_report_user
    ON note_report(user_id);
CREATE INDEX IF NOT EXISTS idx_report_processed_by
    ON note_report(processed_by);
