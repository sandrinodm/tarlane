-- Supports the newest-first (created_at, id) cursor used to page audit logs.
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at, id);
