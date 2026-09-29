-- 管理端用户列表按创建时间分页，并可按状态或角色筛选。
-- 先并发删除同名残留（包括失败的 indisvalid 索引），使 Flyway repair 后重跑可自愈。
-- 本 migration 通过 companion .sql.conf 关闭事务，DROP/CREATE CONCURRENTLY 必须逐条在顶层执行。
DROP INDEX CONCURRENTLY IF EXISTS idx_user_created;
CREATE INDEX CONCURRENTLY idx_user_created
    ON cc_user(created_at DESC, id DESC);
DROP INDEX CONCURRENTLY IF EXISTS idx_user_status_created;
CREATE INDEX CONCURRENTLY idx_user_status_created
    ON cc_user(status, created_at DESC, id DESC);
DROP INDEX CONCURRENTLY IF EXISTS idx_user_role_created;
CREATE INDEX CONCURRENTLY idx_user_role_created
    ON cc_user(role, created_at DESC, id DESC);

-- 用户画像按用户和时间窗口聚合搜索行为。
DROP INDEX CONCURRENTLY IF EXISTS idx_search_user_time;
CREATE INDEX CONCURRENTLY idx_search_user_time
    ON search_query(user_id, timestamp DESC);
