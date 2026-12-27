-- Docker registry review fixes.
--
-- 1. Descriptor identity includes the descriptor purpose. A config and the
--    first layer of the OCI minimal artifact may legitimately name the same
--    blob at position 0, which the old key (repository, manifest, target_kind,
--    target_digest, position) rejected. SQLite cannot change a primary key in
--    place, so the table is rebuilt: create, copy every row, drop, rename,
--    recreate the indexes. Nothing references this table and it has no
--    triggers or views. Neither key contains the other, but existing rows
--    cannot collide on the new one: the manifest parser numbers positions per
--    purpose, and only the Docker registry writes this table. Should a row
--    collide anyway, the INSERT ... SELECT aborts and the migration fails as a
--    whole; no row is dropped.
CREATE TABLE docker_manifest_descriptors_rebuilt (
  repository_name TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('blob', 'manifest')),
  target_digest TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'layer'
    CHECK (purpose IN ('config', 'layer', 'subject', 'reference', 'manifest')),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  size INTEGER CHECK (size IS NULL OR size >= 0),
  media_type TEXT,
  artifact_type TEXT,
  platform_json TEXT CHECK (platform_json IS NULL OR json_valid(platform_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (repository_name, manifest_digest, purpose, position),
  FOREIGN KEY (repository_name, manifest_digest)
    REFERENCES docker_manifests(repository_name, digest) ON DELETE CASCADE,
  CHECK (
    (
      (length(target_digest) = 71 AND substr(target_digest, 1, 7) = 'sha256:')
      OR (length(target_digest) = 135 AND substr(target_digest, 1, 7) = 'sha512:')
    )
    AND substr(target_digest, 8) = lower(substr(target_digest, 8))
    AND substr(target_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
) STRICT;

INSERT INTO docker_manifest_descriptors_rebuilt (
  repository_name, manifest_digest, target_kind, target_digest, purpose, position,
  size, media_type, artifact_type, platform_json, created_at
)
SELECT
  repository_name, manifest_digest, target_kind, target_digest, purpose, position,
  size, media_type, artifact_type, platform_json, created_at
FROM docker_manifest_descriptors;

DROP TABLE docker_manifest_descriptors;
ALTER TABLE docker_manifest_descriptors_rebuilt RENAME TO docker_manifest_descriptors;

CREATE INDEX idx_docker_manifest_descriptors_target
  ON docker_manifest_descriptors(target_kind, target_digest);
CREATE INDEX idx_docker_manifest_descriptors_purpose
  ON docker_manifest_descriptors(repository_name, purpose, target_digest);
CREATE INDEX idx_docker_manifest_descriptors_subject
  ON docker_manifest_descriptors(repository_name, target_digest)
  WHERE purpose = 'subject';
CREATE INDEX idx_docker_manifest_descriptors_config
  ON docker_manifest_descriptors(repository_name, target_digest)
  WHERE purpose = 'config';

-- 2. Upload sessions whose temporary objects still have to be deleted. Set in
--    the same statement that ends the session (commit, cancel, expiry), cleared
--    only after R2 confirmed the deletion, and retried by the scheduled cleanup.
ALTER TABLE docker_uploads
  ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_pending IN (0, 1));
CREATE INDEX idx_docker_uploads_cleanup_pending
  ON docker_uploads(updated_at) WHERE cleanup_pending = 1;

-- 3. R2 objects that may have to be deleted, with the time they were queued.
--    Four writers fill the queue:
--    - a manifest push queues its new object key before it writes the object
--      and takes it off the queue in the batch that publishes the row, so an
--      object whose push failed or crashed stays recorded;
--    - a blob commit does the same with its new object key, removed in the
--      batch that records the blob row; its created_at is set six hours ahead,
--      to avoid retiring ordinary slow copies; atomic publication guards
--      reject any writer whose intent cleanup has already claimed;
--    - the triggers below queue the key of every manifest or blob object a row
--      stops referencing, in the same statement;
--    - an upload request that writes chunk objects first queues one write
--      marker (upload_id set, object_key a marker under the session's key, not
--      an object) and takes it off the queue in the batch that records its
--      chunks. A marker left behind (interrupted writer, lost reply) asks for
--      one more sweep of the session's chunk prefix once the session ended.
--    The scheduled cleanup takes an object key once it is older than a
--    one-hour grace and no manifest or blob row references it, atomically claims
--    it through claimed_at (blocking publication; claimed_at keeps the time of
--    the first claim) and deletes it from R2. A key a trigger queued
--    (writer_done = 1) was referenced by a row, so its put had returned and no
--    put of that unique key can still land: it leaves the queue after that
--    delete. Any other key (a writer's intent, writer_done = 0) stays as a
--    claimed tombstone: after the first delete its created_at moves to the
--    first claim plus the six-hour writer lifetime, so it is deleted exactly
--    once more one grace after that and then leaves the queue, which covers a
--    put whose body R2 had already read when its writer gave up. A writer that
--    fails after its put retires its own key through the same claim. A write
--    marker waits the maximum writer lifetime of an upload request (six hours)
--    plus that grace and is never taken while its session is active (started
--    or receiving). Retiring it flags a terminal session for one more sweep
--    and replaces every marker of the session with one prefix-sweep row
--    (object_key '<session key>.sweep', sweep_prefix the session key,
--    sweep_upload_id the session id). That row has no foreign key, so it
--    survives a repository delete cascading the session away: while the
--    session row exists the flag's sweep covers the prefix; when the row is
--    gone the cleanup sweeps the prefix itself, confirmed by an empty R2
--    listing. Once that first sweep is done the row is kept (claimed_at set,
--    created_at the writer lifetime plus one grace later) and the prefix is
--    listed and emptied once more before the row leaves the queue, giving chunk
--    keys the same late-put coverage as tombstones. Sweep rows have their own
--    index, so a backlog of them never sits in the index range the object
--    drain walks. Every check is an index lookup: r2_key is UNIQUE on both
--    tables and upload ids are matched against the docker_uploads primary key.
CREATE TABLE docker_object_deletions (
  object_key TEXT PRIMARY KEY,
  upload_id TEXT,
  claimed_at INTEGER,
  sweep_prefix TEXT,
  sweep_upload_id TEXT,
  sweep_generation INTEGER NOT NULL DEFAULT 0
    CONSTRAINT docker_object_deletions_sweep_generation_check CHECK (sweep_generation >= 0),
  writer_done INTEGER NOT NULL DEFAULT 0
    CONSTRAINT docker_object_deletions_writer_done_check CHECK (writer_done IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE INDEX idx_docker_object_deletions_created
  ON docker_object_deletions(created_at, object_key) WHERE sweep_prefix IS NULL;
CREATE INDEX idx_docker_object_deletions_sweep
  ON docker_object_deletions(created_at, object_key) WHERE sweep_prefix IS NOT NULL;
CREATE INDEX idx_docker_object_deletions_upload
  ON docker_object_deletions(upload_id) WHERE upload_id IS NOT NULL;

-- A replaced or deleted manifest or blob row queues the object it referenced,
-- marked writer_done: the row only existed after the object's put returned.
-- A key queued again gets a new timestamp, so the grace period always starts
-- when the last row stopped referencing it.
CREATE TRIGGER docker_manifests_queue_replaced_object
AFTER UPDATE OF r2_key ON docker_manifests
FOR EACH ROW
WHEN OLD.r2_key IS NOT NEW.r2_key
BEGIN
  INSERT INTO docker_object_deletions (object_key, writer_done) VALUES (OLD.r2_key, 1)
  ON CONFLICT (object_key) DO UPDATE SET created_at = unixepoch();
END;

CREATE TRIGGER docker_manifests_queue_deleted_object
AFTER DELETE ON docker_manifests
FOR EACH ROW
BEGIN
  INSERT INTO docker_object_deletions (object_key, writer_done) VALUES (OLD.r2_key, 1)
  ON CONFLICT (object_key) DO UPDATE SET created_at = unixepoch();
END;

CREATE TRIGGER docker_blobs_queue_replaced_object
AFTER UPDATE OF r2_key ON docker_blobs
FOR EACH ROW
WHEN OLD.r2_key IS NOT NEW.r2_key
BEGIN
  INSERT INTO docker_object_deletions (object_key, writer_done) VALUES (OLD.r2_key, 1)
  ON CONFLICT (object_key) DO UPDATE SET created_at = unixepoch();
END;

CREATE TRIGGER docker_blobs_queue_deleted_object
AFTER DELETE ON docker_blobs
FOR EACH ROW
BEGIN
  INSERT INTO docker_object_deletions (object_key, writer_done) VALUES (OLD.r2_key, 1)
  ON CONFLICT (object_key) DO UPDATE SET created_at = unixepoch();
END;

-- 4. Tag listing is case-insensitive (OCI distribution spec: "lexical order,
--    i.e. case-insensitive alphanumeric order"), ties broken by the exact tag.
CREATE INDEX idx_docker_tags_repository_ci ON docker_tags(repository_name, lower(tag), tag);

-- 5. Abort primitive for the manifest publication batch. A batch statement
--      INSERT INTO docker_publication_guards (reference)
--      SELECT 'blobs' WHERE (SELECT COUNT(*) ...) < <expected>
--    inserts nothing while every referenced blob and child manifest is still
--    there. When one vanished, the CHECK rejects the row with the constraint
--    name docker_manifest_references_present and D1 rolls the whole batch
--    back. The table therefore stays empty and has no triggers.
CREATE TABLE docker_publication_guards (
  reference TEXT NOT NULL CONSTRAINT docker_manifest_references_present CHECK (0)
) STRICT;

-- A sweeper may clear only the cleanup work it observed. Existing rows start
-- at generation zero; their current cleanup_pending state is preserved.
ALTER TABLE docker_uploads ADD COLUMN cleanup_generation INTEGER NOT NULL DEFAULT 0
  CONSTRAINT docker_uploads_cleanup_generation_check CHECK (cleanup_generation >= 0);

-- A distinct named guard preserves generic server errors for retired intents,
-- independently of the manifest reference-validation error classification.
CREATE TABLE docker_object_publication_guards (
  intent INTEGER NOT NULL CONSTRAINT docker_object_intent_present CHECK (0)
) STRICT;

-- Final PUT retries use expected_digest plus this nullable length to freeze
-- their recorded chunks. Existing sessions stay appendable (NULL).
ALTER TABLE docker_uploads ADD COLUMN commit_final_size INTEGER
  CONSTRAINT docker_uploads_commit_final_size_check CHECK (commit_final_size IS NULL OR commit_final_size >= 0);

-- Persistent R2 listing position; an empty cursor starts a new pass.
CREATE TABLE docker_object_reconciliation (
  id INTEGER PRIMARY KEY CONSTRAINT docker_object_reconciliation_id_check CHECK (id = 1),
  cursor TEXT NOT NULL DEFAULT '',
  sweep_generation INTEGER NOT NULL DEFAULT 0
    CONSTRAINT docker_object_reconciliation_generation_check CHECK (sweep_generation >= 0),
  -- Consecutive listings from the stored cursor that failed; a few reset it.
  list_failures INTEGER NOT NULL DEFAULT 0
    CONSTRAINT docker_object_reconciliation_list_failures_check CHECK (list_failures >= 0)
) STRICT;

-- Indexed references protect every recorded chunk, including legacy keys that
-- do not follow the current session prefix convention. Keep terminal references
-- until the session itself drops them; conservative retention cannot lose data.
CREATE TABLE docker_upload_chunk_objects (
  object_key TEXT NOT NULL,
  upload_id TEXT NOT NULL REFERENCES docker_uploads(id) ON DELETE CASCADE,
  PRIMARY KEY (object_key, upload_id)
) STRICT;
CREATE INDEX idx_docker_upload_chunk_objects_upload ON docker_upload_chunk_objects(upload_id);
-- Only object entries with a text key are references. CASE evaluates in order
-- (unlike AND), so a string or number element never reaches json_type(), which
-- would raise "malformed JSON" on its unquoted text and abort the statement.
INSERT OR IGNORE INTO docker_upload_chunk_objects (object_key, upload_id)
SELECT json_extract(chunk.value, '$.key'), u.id
FROM docker_uploads u, json_each(u.r2_chunks_json) chunk
WHERE CASE WHEN chunk.type = 'object' THEN json_type(chunk.value, '$.key') = 'text' ELSE 0 END;
CREATE TRIGGER docker_upload_chunks_insert AFTER INSERT ON docker_uploads
BEGIN
  INSERT OR IGNORE INTO docker_upload_chunk_objects (object_key, upload_id)
  SELECT json_extract(value, '$.key'), NEW.id FROM json_each(NEW.r2_chunks_json)
  WHERE CASE WHEN type = 'object' THEN json_type(value, '$.key') = 'text' ELSE 0 END;
END;
-- Incremental: an append adds one entry, so only keys that entered or left the
-- list are written. Rewriting the whole set would cost O(chunks) row writes per
-- PATCH, about 8 million for one session appended a chunk at a time.
CREATE TRIGGER docker_upload_chunks_update AFTER UPDATE OF r2_chunks_json ON docker_uploads
BEGIN
  DELETE FROM docker_upload_chunk_objects
  WHERE upload_id = NEW.id AND object_key IN (
    SELECT json_extract(value, '$.key') FROM json_each(OLD.r2_chunks_json)
    WHERE CASE WHEN type = 'object' THEN json_type(value, '$.key') = 'text' ELSE 0 END
    EXCEPT
    SELECT json_extract(value, '$.key') FROM json_each(NEW.r2_chunks_json)
    WHERE CASE WHEN type = 'object' THEN json_type(value, '$.key') = 'text' ELSE 0 END
  );
  INSERT OR IGNORE INTO docker_upload_chunk_objects (object_key, upload_id)
  SELECT json_extract(value, '$.key'), NEW.id FROM json_each(NEW.r2_chunks_json)
  WHERE CASE WHEN type = 'object' THEN json_type(value, '$.key') = 'text' ELSE 0 END
  EXCEPT
  SELECT json_extract(value, '$.key'), NEW.id FROM json_each(OLD.r2_chunks_json)
  WHERE CASE WHEN type = 'object' THEN json_type(value, '$.key') = 'text' ELSE 0 END;
END;

-- Recover recorded temporary objects left by terminal sessions before durable
-- cleanup existed. Queue exact keys, not prefix sweeps: legacy chunks may live
-- outside the session prefix, and published content may share a recorded key.
-- The ordinary queue drain rechecks manifest/blob references when claiming keys.
-- Recorded puts have finished, so these obligations need no late-writer retry.
-- Active owners are excluded even when a terminal session records the same key.
-- Set-based inserts have no bound parameters and no per-session D1 statements.
--
-- A session's own key is queued when it recorded chunks or used R2 multipart:
-- the first registry versions streamed through multipart, completed the upload
-- at the session key itself (no chunk list) and deleted it only after marking
-- the session committed. Sessions with neither never wrote an object there.
-- Only keys in the upload namespace are queued (the bucket is shared with npm,
-- and every historical session and chunk key lives under docker/uploads/).
--
-- The backlog is paced: 2,500 keys fall due per hour from the migration on, in
-- key order, so the hourly cleanup (5,000 objects per run) keeps at least half
-- of its budget for deletions queued later and for prefix sweeps instead of
-- spending whole runs on keys that are mostly already gone. Draining takes
-- about (queued keys / 2,500) hourly runs.
INSERT OR IGNORE INTO docker_object_deletions (object_key, writer_done, created_at)
SELECT candidate.object_key, 1,
  unixepoch() + (ROW_NUMBER() OVER (ORDER BY candidate.object_key) - 1) / 2500 * 3600
FROM (
  SELECT c.object_key
  FROM docker_upload_chunk_objects c JOIN docker_uploads u ON u.id = c.upload_id
  WHERE u.status IN ('committed', 'cancelled', 'failed')
  UNION
  SELECT u.r2_key
  FROM docker_uploads u
  WHERE u.status IN ('committed', 'cancelled', 'failed')
    AND (
      u.r2_multipart_upload_id IS NOT NULL OR u.r2_parts_json <> '[]'
      OR EXISTS (SELECT 1 FROM docker_upload_chunk_objects c WHERE c.upload_id = u.id)
    )
) candidate
WHERE candidate.object_key >= 'docker/uploads/' AND candidate.object_key < 'docker/uploads0'
AND NOT EXISTS (
  SELECT 1 FROM docker_upload_chunk_objects c JOIN docker_uploads u ON u.id = c.upload_id
  WHERE c.object_key = candidate.object_key AND u.status IN ('started', 'receiving')
)
AND NOT EXISTS (
  SELECT 1 FROM docker_uploads u
  WHERE u.r2_key = candidate.object_key AND u.status IN ('started', 'receiving')
);

-- Every session that is terminal now has its cleanup registered above (or had
-- nothing to clean). Moving it off generation zero marks that: a session that
-- reaches a terminal status at generation zero was ended by code from before
-- this migration (a request served while the migration and the deploy are not
-- yet both done), and the scheduled cleanup flags it for a sweep of its prefix.
-- Code from this migration on bumps the generation in the statement that ends
-- a session. The partial index holds only those catch-up candidates.
UPDATE docker_uploads SET cleanup_generation = cleanup_generation + 1
WHERE status IN ('committed', 'cancelled', 'failed');
CREATE INDEX idx_docker_uploads_unregistered_end
  ON docker_uploads(id) WHERE cleanup_generation = 0 AND status IN ('committed', 'cancelled', 'failed');

-- Sessions that still hold an R2 multipart upload id (only the first registry
-- versions created them). The scheduled cleanup aborts the upload of ended
-- sessions, which frees parts that are not visible as objects, and clears the
-- id once R2 confirmed it.
CREATE INDEX idx_docker_uploads_multipart
  ON docker_uploads(updated_at) WHERE r2_multipart_upload_id IS NOT NULL;
