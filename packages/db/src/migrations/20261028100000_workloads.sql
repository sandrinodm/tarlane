-- Workloads: machine identities (CI/CD and Vercel OIDC) that receive read or
-- publish grants on npm packages and organizations. Trusted publishers are
-- migrated into workloads plus publish grants, and the old table is archived
-- and dropped.
PRAGMA defer_foreign_keys = on;

-- Machine identities. A workload holds no permissions itself; grants give it
-- access. The immutable subject ids are typed so exchanges can look workloads
-- up by token claims; provider-specific selectors stay in claims_json.
CREATE TABLE workloads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
    CONSTRAINT workloads_name_check CHECK (length(trim(name)) BETWEEN 1 AND 100),
  description TEXT
    CONSTRAINT workloads_description_check CHECK (description IS NULL OR length(description) <= 500),
  provider TEXT NOT NULL
    CONSTRAINT workloads_provider_check CHECK (provider IN ('github', 'gitlab', 'circleci', 'vercel')),
  claims_json TEXT NOT NULL
    CONSTRAINT workloads_claims_json_check
      CHECK (json_valid(claims_json) AND json_type(claims_json) = 'object' AND length(claims_json) <= 4000),
  subject_owner_id TEXT NOT NULL
    CONSTRAINT workloads_subject_owner_id_check CHECK (length(subject_owner_id) BETWEEN 1 AND 128),
  subject_id TEXT NOT NULL
    CONSTRAINT workloads_subject_id_check CHECK (length(subject_id) BETWEEN 1 AND 128),
  subject_owner_label TEXT,
  subject_label TEXT,
  audience TEXT NOT NULL
    CONSTRAINT workloads_audience_check CHECK (length(audience) BETWEEN 1 AND 200),
  read_token_ttl_seconds INTEGER NOT NULL DEFAULT 1800
    CONSTRAINT workloads_read_token_ttl_seconds_check CHECK (read_token_ttl_seconds BETWEEN 300 AND 3600),
  enabled INTEGER NOT NULL DEFAULT 1
    CONSTRAINT workloads_enabled_check CHECK (enabled IN (0, 1)),
  origin TEXT NOT NULL DEFAULT 'dashboard'
    CONSTRAINT workloads_origin_check CHECK (origin IN ('dashboard', 'npm_trust', 'migration')),
  created_by_user_id TEXT,
  created_by_token_id TEXT,
  last_exchanged_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by_token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL
) STRICT;

-- One workload per identity: duplicates would be indistinguishable under the
-- union semantics of token exchanges.
CREATE UNIQUE INDEX idx_workloads_identity
ON workloads (provider, audience, subject_owner_id, subject_id, claims_json);

-- Supports matching workloads by the immutable ids in a verified OIDC token.
CREATE INDEX idx_workloads_match ON workloads (provider, subject_owner_id, subject_id, enabled);

-- Supports listing workloads by creation time.
CREATE INDEX idx_workloads_created ON workloads (created_at);

-- npm access granted to workloads: read or publish on one package or on every
-- package in one organization scope. Publish grants carry npm's trusted
-- publisher actions (createPackage, createStagedPackage, manageDistTags).
CREATE TABLE npm_workload_grants (
  id TEXT PRIMARY KEY,
  workload_id TEXT NOT NULL,
  package_name TEXT,
  organization_id TEXT,
  permission TEXT NOT NULL
    CONSTRAINT npm_workload_grants_permission_check CHECK (permission IN ('read', 'publish')),
  allow_publish INTEGER NOT NULL DEFAULT 0
    CONSTRAINT npm_workload_grants_allow_publish_check CHECK (allow_publish IN (0, 1)),
  allow_stage INTEGER NOT NULL DEFAULT 0
    CONSTRAINT npm_workload_grants_allow_stage_check CHECK (allow_stage IN (0, 1)),
  allow_dist_tag INTEGER NOT NULL DEFAULT 0
    CONSTRAINT npm_workload_grants_allow_dist_tag_check CHECK (allow_dist_tag IN (0, 1)),
  granted_by_user_id TEXT,
  granted_by_token_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CONSTRAINT npm_workload_grants_target_check CHECK ((package_name IS NULL) <> (organization_id IS NULL)),
  CONSTRAINT npm_workload_grants_actions_check CHECK (
    (permission = 'read' AND allow_publish = 0 AND allow_stage = 0 AND allow_dist_tag = 0)
    OR (permission = 'publish' AND allow_publish + allow_stage + allow_dist_tag >= 1)
  ),
  FOREIGN KEY (workload_id) REFERENCES workloads(id) ON DELETE CASCADE,
  FOREIGN KEY (package_name) REFERENCES npm_packages(name) ON DELETE CASCADE,
  FOREIGN KEY (organization_id) REFERENCES npm_organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (granted_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (granted_by_token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL
) STRICT;

-- One grant per workload and target.
CREATE UNIQUE INDEX idx_npm_workload_grants_workload_package
ON npm_workload_grants (workload_id, package_name)
WHERE package_name IS NOT NULL;
CREATE UNIQUE INDEX idx_npm_workload_grants_workload_organization
ON npm_workload_grants (workload_id, organization_id)
WHERE organization_id IS NOT NULL;

-- Supports listing grants per package and per organization.
CREATE INDEX idx_npm_workload_grants_package ON npm_workload_grants (package_name);
CREATE INDEX idx_npm_workload_grants_organization ON npm_workload_grants (organization_id);

-- One workload per distinct trusted publisher identity. Enabled rows with
-- resolved immutable ids only: disabled rows authorize nothing and rows
-- without ids never match. Identical identities on several packages become
-- one workload with one grant per package. The id and name come from the
-- group's smallest trusted publisher id so the migration is deterministic.
-- The grouping filter mirrors every CHECK of the workloads table: a row that
-- would violate one cannot become a workload (and the migration must not
-- fail because of it), so it is only archived below.
INSERT INTO workloads (
  id, name, provider, claims_json, subject_owner_id, subject_id, subject_owner_label, subject_label,
  audience, origin, created_by_token_id, created_at, updated_at
)
SELECT
  'wl_' || substr(replace(tp.id, '-', ''), -21),
  substr(
    CASE tp.provider WHEN 'github' THEN 'GitHub ' WHEN 'gitlab' THEN 'GitLab ' ELSE 'CircleCI ' END
      || coalesce(tp.repository_owner || '/' || tp.repository_name, tp.repository_name, tp.repository_id)
      || coalesce(' · ' || tp.workflow_filename, '')
      || coalesce(' · ' || tp.environment, ''),
    1,
    100
  ),
  tp.provider, tp.claims_json, tp.repository_owner_id, tp.repository_id, tp.repository_owner, tp.repository_name,
  tp.audience, 'migration', NULL, identity_group.created_at, identity_group.updated_at
FROM (
  SELECT min(id) AS first_id, min(created_at) AS created_at, max(updated_at) AS updated_at
  FROM npm_trusted_publishers
  WHERE enabled = 1
    AND repository_id IS NOT NULL
    AND repository_owner_id IS NOT NULL
    AND provider IN ('github', 'gitlab', 'circleci')
    AND length(audience) BETWEEN 1 AND 200
    AND length(repository_owner_id) BETWEEN 1 AND 128
    AND length(repository_id) BETWEEN 1 AND 128
    AND CASE WHEN json_valid(claims_json) THEN json_type(claims_json) = 'object' ELSE 0 END
    AND length(claims_json) <= 4000
  GROUP BY provider, audience, repository_owner_id, repository_id, claims_json
) AS identity_group
JOIN npm_trusted_publishers AS tp ON tp.id = identity_group.first_id;

-- One publish grant per migrated trusted publisher, keeping the trusted
-- publisher id as the grant id so `npm trust revoke --id` keeps working. A
-- permission list npm would reject (empty, or with an unknown value) only
-- ever allowed reading, so it becomes a read grant.
INSERT INTO npm_workload_grants (
  id, workload_id, package_name, permission, allow_publish, allow_stage, allow_dist_tag,
  granted_by_token_id, created_at, updated_at
)
SELECT
  tp.id,
  w.id,
  tp.package_name,
  CASE WHEN p.valid THEN 'publish' ELSE 'read' END,
  CASE WHEN p.valid THEN p.has_publish ELSE 0 END,
  CASE WHEN p.valid THEN p.has_stage ELSE 0 END,
  CASE WHEN p.valid THEN p.has_dist_tag ELSE 0 END,
  tp.created_by_token_id,
  tp.created_at,
  tp.updated_at
FROM npm_trusted_publishers AS tp
JOIN workloads AS w
  ON w.provider = tp.provider
  AND w.audience = tp.audience
  AND w.claims_json = tp.claims_json
  AND w.subject_owner_id = tp.repository_owner_id
  AND w.subject_id = tp.repository_id
JOIN (
  SELECT
    id AS tp_id,
    (
      json_type(permissions_json) = 'array'
      AND json_array_length(permissions_json) > 0
      AND NOT EXISTS (
        SELECT 1
        FROM json_each(permissions_json)
        WHERE type <> 'text' OR value NOT IN ('createPackage', 'createStagedPackage', 'manageDistTags')
      )
    ) AS valid,
    EXISTS (
      SELECT 1 FROM json_each(permissions_json) WHERE type = 'text' AND value = 'createPackage'
    ) AS has_publish,
    EXISTS (
      SELECT 1 FROM json_each(permissions_json) WHERE type = 'text' AND value = 'createStagedPackage'
    ) AS has_stage,
    EXISTS (
      SELECT 1 FROM json_each(permissions_json) WHERE type = 'text' AND value = 'manageDistTags'
    ) AS has_dist_tag
  FROM npm_trusted_publishers
) AS p ON p.tp_id = tp.id
WHERE tp.enabled = 1;

-- Replay protection accepts Vercel OIDC tokens. Nothing references this
-- table, so it is rebuilt with a wider provider list and copied unchanged.
CREATE TABLE npm_oidc_replay_nonces_new (
  provider TEXT NOT NULL
    CONSTRAINT npm_oidc_replay_nonces_provider_check CHECK (provider IN ('github', 'gitlab', 'circleci', 'vercel')),
  issuer TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  jti_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, issuer, subject_hash, jti_hash)
) STRICT;
INSERT INTO npm_oidc_replay_nonces_new (provider, issuer, subject_hash, jti_hash, expires_at, created_at)
SELECT provider, issuer, subject_hash, jti_hash, expires_at, created_at FROM npm_oidc_replay_nonces;
DROP TABLE npm_oidc_replay_nonces;
ALTER TABLE npm_oidc_replay_nonces_new RENAME TO npm_oidc_replay_nonces;
CREATE INDEX idx_npm_oidc_replay_nonces_expires ON npm_oidc_replay_nonces(expires_at);

-- Every trusted publisher row, including disabled and unmigrated ones, is
-- kept for one release for audit and manual recovery. The archive has no
-- foreign keys so nothing cascades into it; a later migration drops it.
CREATE TABLE npm_trusted_publishers_archive (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  provider TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  repository_owner TEXT,
  repository_name TEXT,
  repository_id TEXT,
  repository_owner_id TEXT,
  workflow_filename TEXT,
  workflow_ref TEXT,
  environment TEXT,
  branch_pattern TEXT,
  audience TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  created_by_token_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
INSERT INTO npm_trusted_publishers_archive (
  id, package_name, provider, claims_json, permissions_json, repository_owner, repository_name,
  repository_id, repository_owner_id, workflow_filename, workflow_ref, environment, branch_pattern,
  audience, enabled, created_by_token_id, created_at, updated_at
)
SELECT
  id, package_name, provider, claims_json, permissions_json, repository_owner, repository_name,
  repository_id, repository_owner_id, workflow_filename, workflow_ref, environment, branch_pattern,
  audience, enabled, created_by_token_id, created_at, updated_at
FROM npm_trusted_publishers;

-- OIDC sessions lose their trusted publisher reference and gain a kind, the
-- provider, and unverified client metadata. Workloads are linked through
-- npm_oidc_session_workloads. The trusted publisher of each session is kept
-- aside in a helper table so sessions can be relinked after the rebuild.
CREATE TABLE npm_oidc_session_tp_map AS
SELECT token_id, trusted_publisher_id FROM npm_oidc_sessions;

-- This trigger on npm_tokens references npm_oidc_sessions, so it is dropped
-- before the rebuild (renaming validates triggers) and recreated afterwards.
-- Everything that can fail on data (the workload inserts) and the independent
-- table rebuilds run before this point, and the trigger is recreated first
-- after the rename, so the window without it is just the session rebuild.
DROP TRIGGER npm_tokens_oidc_session_update_check;

CREATE TABLE npm_oidc_sessions_new (
  token_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'publish'
    CONSTRAINT npm_oidc_sessions_kind_check CHECK (kind IN ('publish', 'install')),
  provider TEXT NOT NULL
    CONSTRAINT npm_oidc_sessions_provider_check CHECK (provider IN ('github', 'gitlab', 'circleci', 'vercel')),
  provider_subject_hash TEXT NOT NULL,
  repository TEXT NOT NULL,
  ref TEXT,
  sha TEXT,
  run_id TEXT,
  run_attempt TEXT,
  workflow_ref TEXT,
  environment TEXT,
  client_metadata_json TEXT NOT NULL DEFAULT '{}'
    CONSTRAINT npm_oidc_sessions_client_metadata_json_check CHECK (json_valid(client_metadata_json)),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (token_id) REFERENCES npm_tokens(id) ON DELETE CASCADE
) STRICT;

INSERT INTO npm_oidc_sessions_new (
  token_id, kind, provider, provider_subject_hash, repository, ref, sha, run_id, run_attempt,
  workflow_ref, environment, client_metadata_json, expires_at, created_at
)
SELECT
  s.token_id, 'publish', tp.provider, s.provider_subject_hash, s.repository, s.ref, s.sha, s.run_id,
  s.run_attempt, s.workflow_ref, s.environment, '{}', s.expires_at, s.created_at
FROM npm_oidc_sessions AS s
JOIN npm_trusted_publishers AS tp ON tp.id = s.trusted_publisher_id;

-- No table references npm_oidc_sessions, so dropping it cascades nothing.
DROP TABLE npm_oidc_sessions;
ALTER TABLE npm_oidc_sessions_new RENAME TO npm_oidc_sessions;

CREATE TRIGGER npm_tokens_oidc_session_update_check
BEFORE UPDATE OF kind, expires_at ON npm_tokens
FOR EACH ROW
WHEN EXISTS (
    SELECT 1
    FROM npm_oidc_sessions
    WHERE token_id = OLD.id
  )
  AND (
    NEW.kind <> 'oidc_session'
    OR NEW.expires_at IS NULL
    OR EXISTS (
      SELECT 1
      FROM npm_oidc_sessions
      WHERE token_id = OLD.id
        AND expires_at <> NEW.expires_at
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'OIDC session token kind and expiry cannot drift');
END;

CREATE TRIGGER npm_oidc_sessions_token_insert_check
BEFORE INSERT ON npm_oidc_sessions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM npm_tokens
  WHERE id = NEW.token_id
    AND kind = 'oidc_session'
    AND expires_at = NEW.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'OIDC sessions require an oidc_session token with matching expiry');
END;

CREATE TRIGGER npm_oidc_sessions_token_update_check
BEFORE UPDATE OF token_id, expires_at ON npm_oidc_sessions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM npm_tokens
  WHERE id = NEW.token_id
    AND kind = 'oidc_session'
    AND expires_at = NEW.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'OIDC sessions require an oidc_session token with matching expiry');
END;

-- Supports pruning expired sessions.
CREATE INDEX idx_npm_oidc_sessions_expires ON npm_oidc_sessions (expires_at);

-- Workloads that authorized each OIDC session. An install session can come
-- from several workloads; revoking a workload's sessions is one indexed query.
CREATE TABLE npm_oidc_session_workloads (
  token_id TEXT NOT NULL,
  workload_id TEXT NOT NULL,
  PRIMARY KEY (token_id, workload_id),
  FOREIGN KEY (token_id) REFERENCES npm_oidc_sessions(token_id) ON DELETE CASCADE,
  FOREIGN KEY (workload_id) REFERENCES workloads(id) ON DELETE CASCADE
) STRICT;

-- Supports finding the sessions of a workload.
CREATE INDEX idx_npm_oidc_session_workloads_workload ON npm_oidc_session_workloads (workload_id);

-- Sessions of migrated trusted publishers are linked to their workload.
-- Sessions of disabled or unmigrated trusted publishers stay, unlinked.
INSERT INTO npm_oidc_session_workloads (token_id, workload_id)
SELECT m.token_id, g.workload_id
FROM npm_oidc_session_tp_map AS m
JOIN npm_workload_grants AS g ON g.id = m.trusted_publisher_id
JOIN npm_oidc_sessions AS s ON s.token_id = m.token_id;

DROP TABLE npm_oidc_session_tp_map;

-- Nothing references npm_trusted_publishers any more.
DROP TABLE npm_trusted_publishers;
