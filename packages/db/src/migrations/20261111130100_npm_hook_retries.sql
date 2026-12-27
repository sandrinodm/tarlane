-- Pending hook delivery retries. A row exists only while a delivery may still be attempted: it is deleted
-- on success, on a terminal outcome, when retries are exhausted or given up, and when the hook's endpoint
-- or secret changes. The exact signed body lives in R2 under `payload_key`, never in D1.
CREATE TABLE npm_hook_deliveries (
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
);
CREATE INDEX idx_npm_hook_deliveries_due ON npm_hook_deliveries(next_attempt_at);
CREATE INDEX idx_npm_hook_deliveries_hook ON npm_hook_deliveries(hook_id);
CREATE INDEX idx_npm_hook_deliveries_created ON npm_hook_deliveries(created_at);
-- Change sequence of the delivery that last wrote `last_delivery_at` / `last_response_code`, so a late retry
-- of an older change never overwrites the status of a newer delivery. Existing hooks start with NULL.
ALTER TABLE npm_hooks ADD COLUMN last_delivery_seq INTEGER;
