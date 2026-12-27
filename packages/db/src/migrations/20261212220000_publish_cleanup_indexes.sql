-- Limit recovery scans to failed or unfinished publications and cancelled
-- uploads. Completed releases and ordinary layer downloads need no backfill.
CREATE INDEX idx_npm_publish_attempts_pending_cleanup
  ON npm_publish_attempts(started_at)
  WHERE status IN ('started', 'r2_uploaded') OR (status = 'failed' AND r2_key IS NOT NULL);

CREATE INDEX idx_docker_cancelled_upload_digests
  ON docker_uploads(expected_digest)
  WHERE status = 'cancelled' AND expected_digest IS NOT NULL;
