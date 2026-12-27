-- Rebuild the two tables that were created without STRICT, so SQLite enforces their column types like
-- it does everywhere else. SQLite cannot add STRICT to an existing table. Nothing references either
-- table, so dropping the old one cascades into no other rows.
CREATE TABLE npm_registry_signing_keys_new (
  key_id TEXT PRIMARY KEY NOT NULL,
  public_key TEXT NOT NULL
) STRICT;
INSERT INTO npm_registry_signing_keys_new (key_id, public_key)
SELECT key_id, public_key FROM npm_registry_signing_keys;
DROP TABLE npm_registry_signing_keys;
ALTER TABLE npm_registry_signing_keys_new RENAME TO npm_registry_signing_keys;

CREATE TABLE npm_hook_deliveries_new (
  id TEXT PRIMARY KEY NOT NULL,
  hook_id TEXT NOT NULL REFERENCES npm_hooks(id) ON DELETE CASCADE,
  change_seq INTEGER NOT NULL,
  package_name TEXT NOT NULL,
  payload_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  target_fingerprint TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_response_code INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
INSERT INTO npm_hook_deliveries_new (
  id, hook_id, change_seq, package_name, payload_key, signature, target_fingerprint, attempts,
  next_attempt_at, last_response_code, created_at
)
SELECT
  id, hook_id, change_seq, package_name, payload_key, signature, target_fingerprint, attempts,
  next_attempt_at, last_response_code, created_at
FROM npm_hook_deliveries;
DROP TABLE npm_hook_deliveries;
ALTER TABLE npm_hook_deliveries_new RENAME TO npm_hook_deliveries;
CREATE INDEX idx_npm_hook_deliveries_due ON npm_hook_deliveries(next_attempt_at);
CREATE INDEX idx_npm_hook_deliveries_hook ON npm_hook_deliveries(hook_id);
CREATE INDEX idx_npm_hook_deliveries_created ON npm_hook_deliveries(created_at);
