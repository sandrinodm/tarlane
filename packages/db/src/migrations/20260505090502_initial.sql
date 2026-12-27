-- Stores dashboard-managed npm organizations. The slug owns the matching
-- npm scope, so slug "acme" owns package names under "@acme/".
CREATE TABLE npm_organizations (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'archived')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (slug = lower(slug)),
  CHECK (length(slug) >= 1),
  CHECK (slug NOT GLOB '*[^a-z0-9._~-]*'),
  CHECK (slug NOT GLOB '[._~]*'),
  CHECK (scope = '@' || slug)
) STRICT;

-- Supports the package ownership composite foreign key.
CREATE UNIQUE INDEX idx_npm_organizations_id_scope ON npm_organizations(id, scope);

-- Supports filtering active and archived organizations on dashboard screens.
CREATE INDEX idx_npm_organizations_status ON npm_organizations(status);

-- Stores package-level metadata, npm-facing names, visibility, readme content,
-- JSON metadata, and timestamps for registry listing and package document reads.
CREATE TABLE npm_packages (
  name TEXT PRIMARY KEY,
  normalized_name TEXT NOT NULL UNIQUE,
  scope TEXT,
  organization_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('public', 'private')),
  description TEXT,
  readme TEXT,
  readme_r2_key TEXT,
  readme_filename TEXT,
  homepage TEXT,
  repository_json TEXT CHECK (repository_json IS NULL OR json_valid(repository_json)),
  keywords_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(keywords_json)),
  license TEXT,
  author_json TEXT CHECK (author_json IS NULL OR json_valid(author_json)),
  maintainers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(maintainers_json)),
  latest_version TEXT,
  metadata_rev TEXT NOT NULL DEFAULT '0-0000000000000000',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (readme IS NULL OR length(readme) <= 262144),
  CHECK (organization_id IS NULL OR scope IS NOT NULL),
  FOREIGN KEY (organization_id, scope) REFERENCES npm_organizations(id, scope)
) STRICT;

-- Speeds organization detail package listings and registry ownership checks.
CREATE INDEX idx_npm_packages_organization ON npm_packages(organization_id);

-- Speeds scoped package listings and filtering by npm scope.
CREATE INDEX idx_npm_packages_scope ON npm_packages(scope);

-- Supports ordering packages by recent metadata updates.
CREATE INDEX idx_npm_packages_updated_at ON npm_packages(updated_at);

-- Stores registry access tokens, including admin, automation, and temporary
-- OIDC session tokens, plus revocation, expiration, and audit metadata.
CREATE TABLE npm_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  token_prefix TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  token_mask TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'automation'
    CHECK (kind IN ('admin', 'automation', 'oidc_session')),
  readonly INTEGER NOT NULL DEFAULT 0 CHECK (readonly IN (0, 1)),
  can_read INTEGER NOT NULL DEFAULT 1 CHECK (can_read IN (0, 1)),
  can_publish INTEGER NOT NULL DEFAULT 0 CHECK (can_publish IN (0, 1)),
  bypass_2fa INTEGER NOT NULL DEFAULT 0 CHECK (bypass_2fa IN (0, 1)),
  cidr_whitelist_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cidr_whitelist_json)),
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (kind = 'oidc_session' OR owner_user_id IS NOT NULL)
) STRICT;

-- Supports filtering tokens by token class during auth and administration.
CREATE INDEX idx_npm_tokens_kind ON npm_tokens(kind);

-- Supports user-management token inventory views.
CREATE INDEX idx_npm_tokens_owner ON npm_tokens(owner_user_id);

-- Supports expiration checks and cleanup of expired tokens.
CREATE INDEX idx_npm_tokens_expires ON npm_tokens(expires_at);

-- Supports revocation checks and token administration views.
CREATE INDEX idx_npm_tokens_revoked ON npm_tokens(revoked_at);

-- Stores each package version's manifests, dependency metadata, publish status,
-- publisher token reference, and lifecycle timestamps.
CREATE TABLE npm_package_versions (
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'publishing'
    CHECK (status IN ('publishing', 'active', 'failed', 'yanked')),
  manifest_json TEXT NOT NULL
    CHECK (json_valid(manifest_json))
    CHECK (
      COALESCE(
        json_type(manifest_json, '$') = 'object'
        AND json_type(manifest_json, '$.name') = 'text'
        AND json_extract(manifest_json, '$.name') = package_name
        AND json_type(manifest_json, '$.version') = 'text'
        AND json_extract(manifest_json, '$.version') = version,
        0
      )
    ),
  abbreviated_manifest_json TEXT NOT NULL
    CHECK (json_valid(abbreviated_manifest_json))
    CHECK (
      COALESCE(
        json_type(abbreviated_manifest_json, '$') = 'object'
        AND json_type(abbreviated_manifest_json, '$.name') = 'text'
        AND json_extract(abbreviated_manifest_json, '$.name') = package_name
        AND json_type(abbreviated_manifest_json, '$.version') = 'text'
        AND json_extract(abbreviated_manifest_json, '$.version') = version,
        0
      )
    ),
  manifest_summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(manifest_summary_json)),
  description TEXT,
  keywords_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(keywords_json)),
  dependencies_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(dependencies_json)),
  dev_dependencies_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(dev_dependencies_json)),
  peer_dependencies_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(peer_dependencies_json)),
  optional_dependencies_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(optional_dependencies_json)),
  license TEXT,
  git_head TEXT,
  npm_user_json TEXT CHECK (npm_user_json IS NULL OR json_valid(npm_user_json)),
  deprecated TEXT,
  readme_r2_key TEXT,
  readme_filename TEXT,
  readme_content_type TEXT,
  readme_length INTEGER CHECK (readme_length IS NULL OR readme_length >= 0),
  published_by_token_id TEXT,
  publish_attempt_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  activated_at INTEGER,
  failed_at INTEGER,
  failure_reason TEXT,
  PRIMARY KEY (package_name, version),
  FOREIGN KEY (package_name) REFERENCES npm_packages(name) ON DELETE CASCADE,
  FOREIGN KEY (published_by_token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL,
  FOREIGN KEY (publish_attempt_id) REFERENCES npm_publish_attempts(id) ON DELETE SET NULL
) STRICT;

-- Supports listing versions for a package by publication lifecycle status.
CREATE INDEX idx_npm_package_versions_status ON npm_package_versions(package_name, status);

-- Supports chronological version queries across the registry.
CREATE INDEX idx_npm_package_versions_created ON npm_package_versions(created_at);

-- Supports audit queries that find versions published by a token.
CREATE INDEX idx_npm_package_versions_token ON npm_package_versions(published_by_token_id);

-- Ensures each stored version readme object belongs to a single version.
CREATE UNIQUE INDEX idx_npm_package_versions_readme_r2_key
  ON npm_package_versions(readme_r2_key)
  WHERE readme_r2_key IS NOT NULL;

-- Maps npm distribution tags, such as latest or beta, to concrete package
-- versions.
CREATE TABLE npm_dist_tags (
  package_name TEXT NOT NULL,
  tag TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (package_name, tag),
  FOREIGN KEY (package_name) REFERENCES npm_packages(name) ON DELETE CASCADE,
  FOREIGN KEY (package_name, version) REFERENCES npm_package_versions(package_name, version)
) STRICT;

-- Supports resolving and cleaning tag references for a package version.
CREATE INDEX idx_npm_dist_tags_version ON npm_dist_tags(package_name, version);

CREATE TRIGGER npm_dist_tags_active_insert_check
BEFORE INSERT ON npm_dist_tags
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM npm_package_versions
  WHERE package_name = NEW.package_name
    AND version = NEW.version
    AND status = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'dist-tag target version must be active');
END;

CREATE TRIGGER npm_dist_tags_active_update_check
BEFORE UPDATE OF package_name, version ON npm_dist_tags
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM npm_package_versions
  WHERE package_name = NEW.package_name
    AND version = NEW.version
    AND status = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'dist-tag target version must be active');
END;

CREATE TRIGGER npm_dist_tags_latest_insert_sync
AFTER INSERT ON npm_dist_tags
FOR EACH ROW
WHEN NEW.tag = 'latest'
BEGIN
  UPDATE npm_packages
  SET latest_version = NEW.version
  WHERE name = NEW.package_name;
END;

CREATE TRIGGER npm_dist_tags_latest_update_sync
AFTER UPDATE OF package_name, tag, version ON npm_dist_tags
FOR EACH ROW
BEGIN
  UPDATE npm_packages
  SET latest_version = NULL
  WHERE OLD.tag = 'latest'
    AND name = OLD.package_name
    AND latest_version = OLD.version;

  UPDATE npm_packages
  SET latest_version = NEW.version
  WHERE NEW.tag = 'latest'
    AND name = NEW.package_name;
END;

CREATE TRIGGER npm_dist_tags_latest_delete_sync
AFTER DELETE ON npm_dist_tags
FOR EACH ROW
WHEN OLD.tag = 'latest'
BEGIN
  UPDATE npm_packages
  SET latest_version = NULL
  WHERE name = OLD.package_name
    AND latest_version = OLD.version;
END;

CREATE TRIGGER npm_package_versions_dist_tag_status_update_check
BEFORE UPDATE OF status ON npm_package_versions
FOR EACH ROW
WHEN OLD.status = 'active'
  AND NEW.status <> 'active'
  AND EXISTS (
    SELECT 1
    FROM npm_dist_tags
    WHERE package_name = OLD.package_name
      AND version = OLD.version
  )
BEGIN
  SELECT RAISE(ABORT, 'tagged versions cannot be made inactive');
END;

CREATE TRIGGER npm_packages_latest_version_insert_check
BEFORE INSERT ON npm_packages
FOR EACH ROW
WHEN NEW.latest_version IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM npm_dist_tags
    INNER JOIN npm_package_versions
      ON npm_package_versions.package_name = npm_dist_tags.package_name
      AND npm_package_versions.version = npm_dist_tags.version
    WHERE npm_dist_tags.package_name = NEW.name
      AND npm_dist_tags.tag = 'latest'
      AND npm_dist_tags.version = NEW.latest_version
      AND npm_package_versions.status = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'latest_version must match the active latest dist-tag target');
END;

CREATE TRIGGER npm_packages_latest_version_update_check
BEFORE UPDATE OF latest_version ON npm_packages
FOR EACH ROW
WHEN NEW.latest_version IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM npm_dist_tags
    INNER JOIN npm_package_versions
      ON npm_package_versions.package_name = npm_dist_tags.package_name
      AND npm_package_versions.version = npm_dist_tags.version
    WHERE npm_dist_tags.package_name = NEW.name
      AND npm_dist_tags.tag = 'latest'
      AND npm_dist_tags.version = NEW.latest_version
      AND npm_package_versions.status = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'latest_version must match the active latest dist-tag target');
END;

CREATE TRIGGER npm_package_versions_latest_status_update_check
BEFORE UPDATE OF status ON npm_package_versions
FOR EACH ROW
WHEN OLD.status = 'active'
  AND NEW.status <> 'active'
  AND EXISTS (
    SELECT 1
    FROM npm_packages
    WHERE name = OLD.package_name
      AND latest_version = OLD.version
  )
BEGIN
  SELECT RAISE(ABORT, 'active latest_version cannot be made inactive');
END;

-- Tracks uploaded package assets stored in R2, including tarballs, provenance,
-- signatures, content metadata, integrity hashes, and object identifiers.
CREATE TABLE npm_attachments (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tarball', 'provenance', 'signature', 'other')),
  attachment_name TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  r2_key TEXT NOT NULL UNIQUE,
  length INTEGER NOT NULL CHECK (length >= 0),
  sha1 TEXT,
  sha512_integrity TEXT,
  r2_etag TEXT,
  r2_version TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (package_name, version) REFERENCES npm_package_versions(package_name, version) ON DELETE CASCADE,
  UNIQUE (package_name, version, attachment_name),
  CHECK (
    kind <> 'tarball'
    OR (
      sha1 IS NOT NULL
      AND length(sha1) > 0
      AND sha512_integrity IS NOT NULL
      AND length(sha512_integrity) > 0
    )
  )
) STRICT;

-- Supports listing all stored assets for a package version.
CREATE INDEX idx_npm_attachments_package_version ON npm_attachments(package_name, version);

-- Supports looking up a specific asset kind, such as tarballs, for a version.
CREATE INDEX idx_npm_attachments_kind ON npm_attachments(package_name, version, kind);

CREATE UNIQUE INDEX idx_npm_attachments_one_tarball ON npm_attachments(package_name, version)
WHERE kind = 'tarball';

-- Stores fine-grained permission grants attached to access tokens for package
-- entities, actions, and targets.
CREATE TABLE npm_token_scopes (
  token_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (token_id, entity, action, target),
  FOREIGN KEY (token_id) REFERENCES npm_tokens(id) ON DELETE CASCADE
) STRICT;

-- Stores trusted OIDC publisher rules for packages, including provider-specific
-- claims and repository/workflow constraints.
CREATE TABLE npm_trusted_publishers (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'github'
    CONSTRAINT npm_trusted_publishers_provider_check CHECK (provider IN ('github', 'gitlab')),
  claims_json TEXT NOT NULL
    CONSTRAINT npm_trusted_publishers_claims_json_check CHECK (json_valid(claims_json)),
  repository_owner TEXT,
  repository_name TEXT,
  repository_id TEXT,
  repository_owner_id TEXT,
  workflow_filename TEXT,
  workflow_ref TEXT,
  environment TEXT,
  branch_pattern TEXT,
  audience TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by_token_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (package_name) REFERENCES npm_packages(name) ON DELETE CASCADE,
  FOREIGN KEY (created_by_token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL
) STRICT;

-- Supports finding enabled trusted publishers for a package during publish auth.
CREATE INDEX idx_npm_trusted_publishers_package ON npm_trusted_publishers(package_name, enabled);

-- Supports provider and repository-owner/name lookups for OIDC claim matching.
CREATE INDEX idx_npm_trusted_publishers_repo ON npm_trusted_publishers(provider, repository_owner, repository_name);

-- Supports OIDC claim matching on immutable repository and owner ids.
CREATE INDEX idx_npm_trusted_publishers_repo_ids
ON npm_trusted_publishers (provider, repository_owner_id, repository_id);

-- Supports provider-scoped package lookups while filtering disabled rules.
CREATE INDEX idx_npm_trusted_publishers_provider_package ON npm_trusted_publishers(provider, package_name, enabled);

-- Prevents duplicate trusted publisher identities for the same package,
-- provider, and normalized claims payload.
CREATE UNIQUE INDEX idx_npm_trusted_publishers_identity ON npm_trusted_publishers(
  package_name,
  provider,
  claims_json
);

-- Stores temporary tokens minted from trusted OIDC publisher exchanges and the
-- source run metadata needed for audit and expiry checks.
CREATE TABLE npm_oidc_sessions (
  token_id TEXT PRIMARY KEY,
  trusted_publisher_id TEXT NOT NULL,
  provider_subject_hash TEXT NOT NULL,
  repository TEXT NOT NULL,
  ref TEXT,
  sha TEXT,
  run_id TEXT,
  run_attempt TEXT,
  workflow_ref TEXT,
  environment TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (token_id) REFERENCES npm_tokens(id) ON DELETE CASCADE,
  FOREIGN KEY (trusted_publisher_id) REFERENCES npm_trusted_publishers(id) ON DELETE CASCADE
) STRICT;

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

-- Records used OIDC nonce/JTI hashes per provider, issuer, and subject so
-- publish tokens cannot be replayed before their expiry window closes.
CREATE TABLE npm_oidc_replay_nonces (
  provider TEXT NOT NULL
    CONSTRAINT npm_oidc_replay_nonces_provider_check CHECK (provider IN ('github', 'gitlab')),
  issuer TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  jti_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, issuer, subject_hash, jti_hash)
) STRICT;

-- Supports cleanup of expired OIDC replay protection records.
CREATE INDEX idx_npm_oidc_replay_nonces_expires ON npm_oidc_replay_nonces(expires_at);

-- Stores weighted search terms per package version for registry search indexing.
CREATE TABLE npm_search_tokens (
  token TEXT NOT NULL,
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (token, package_name, version),
  FOREIGN KEY (package_name, version) REFERENCES npm_package_versions(package_name, version) ON DELETE CASCADE
) STRICT;

-- Supports rebuilding or removing search terms for a package version.
CREATE INDEX idx_npm_search_tokens_package ON npm_search_tokens(package_name, version);

-- Tracks package publish workflows from start through R2 upload, activation, or
-- failure, including diagnostic error details.
CREATE TABLE npm_publish_attempts (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  token_id TEXT,
  status TEXT NOT NULL DEFAULT 'started'
    CHECK (status IN ('started', 'r2_uploaded', 'active', 'failed')),
  r2_key TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  finished_at INTEGER,
  FOREIGN KEY (token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL
) STRICT;

-- Stores dashboard users allowed to access the management app.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

-- Stores OAuth/OIDC identities linked to dashboard users.
CREATE TABLE user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
  provider_subject TEXT NOT NULL,
  email TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  provider_claims_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(provider_claims_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (provider, provider_subject)
) STRICT;

CREATE INDEX idx_user_identities_user ON user_identities(user_id);
CREATE INDEX idx_user_identities_email ON user_identities(email);

-- Stores opaque D1-backed dashboard sessions.
CREATE TABLE user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  last_ip TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
  idle_expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX idx_user_sessions_idle_expires ON user_sessions(idle_expires_at);
CREATE INDEX idx_user_sessions_absolute_expires ON user_sessions(absolute_expires_at);

-- Stores append-only audit logs for dashboard auth, registry actions,
-- package operations, maintenance actions, and future artifact ecosystems.
CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'system'
    CHECK (actor_type IN ('user', 'token', 'oidc', 'system', 'anonymous')),
  actor_user_id TEXT,
  actor_token_id TEXT,
  -- Generic token actor references so audit events can point at either npm
  -- token rows or Docker credential/session rows without overloading npm FKs.
  actor_token_kind TEXT,
  actor_token_ref TEXT,
  actor_label TEXT,
  target_type TEXT,
  target_id TEXT,
  artifact_kind TEXT,
  artifact_name TEXT,
  artifact_reference TEXT,
  ip_address TEXT,
  user_agent TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (actor_token_id) REFERENCES npm_tokens(id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_audit_logs_artifact
  ON audit_logs(artifact_kind, artifact_name, artifact_reference, created_at);

CREATE INDEX idx_audit_logs_type
  ON audit_logs(event_type, created_at);

CREATE INDEX idx_audit_logs_actor_token
  ON audit_logs(actor_token_id, created_at);

CREATE INDEX idx_audit_logs_actor_token_ref
  ON audit_logs(actor_token_kind, actor_token_ref, created_at);

CREATE INDEX idx_audit_logs_actor_user
  ON audit_logs(actor_user_id, created_at);

CREATE INDEX idx_audit_logs_target
  ON audit_logs(target_type, target_id, created_at);

-- Preserve package scope metadata when an organization is deleted, while
-- clearing ownership before the composite foreign key is checked.
CREATE TRIGGER npm_organizations_package_ownership_delete_clear
AFTER DELETE ON npm_organizations
FOR EACH ROW
BEGIN
  UPDATE npm_packages
  SET organization_id = NULL
  WHERE organization_id = OLD.id
    AND scope = OLD.scope;
END;

-- Stores the singleton npm passthrough configuration.
CREATE TABLE npm_passthrough_settings (
  id TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  min_release_age_seconds INTEGER NOT NULL DEFAULT 0
    CHECK (min_release_age_seconds BETWEEN 0 AND 31536000),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

-- Stores ordered upstream npm registries consulted by passthrough reads.
CREATE TABLE npm_upstream_registries (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  url TEXT NOT NULL CHECK (url GLOB 'https://*/' OR url GLOB 'http://*/'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  request_timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (request_timeout_ms BETWEEN 1000 AND 60000),
  on_error TEXT NOT NULL DEFAULT 'stop' CHECK (on_error IN ('stop', 'continue')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE INDEX idx_npm_upstream_registries_enabled_order
ON npm_upstream_registries(enabled, sort_order, id);

INSERT INTO npm_passthrough_settings (id, enabled)
VALUES ('default', 0);

INSERT INTO npm_upstream_registries (id, name, url, enabled, sort_order, request_timeout_ms, on_error)
VALUES ('npmjs', 'npmjs', 'https://registry.npmjs.org/', 1, 100, 10000, 'stop');

-- Adds Docker/OCI registry metadata alongside npm registry tables. Docker
-- tables use a dedicated prefix so protocol-specific auth, upload, and tagging
-- behavior can evolve without changing npm table contracts.

-- Stores Docker/OCI repository metadata addressed by normalized repository path.
CREATE TABLE docker_repositories (
  name TEXT PRIMARY KEY,
  normalized_name TEXT NOT NULL UNIQUE,
  namespace TEXT,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('public', 'private')),
  description TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (length(name) > 0),
  CHECK (name = normalized_name),
  CHECK (name = lower(name)),
  CHECK (name NOT LIKE '%//%'),
  CHECK (name NOT LIKE '/%' AND name NOT LIKE '%/'),
  CHECK (name NOT LIKE '%..%')
) STRICT;

CREATE INDEX idx_docker_repositories_namespace ON docker_repositories(namespace);
CREATE INDEX idx_docker_repositories_visibility ON docker_repositories(visibility);

-- Stores source credentials used for Docker login and token exchanges. Raw
-- secrets are not persisted; only prefixes, hashes, and safe masks are stored.
CREATE TABLE docker_credentials (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  token_prefix TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  token_mask TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'automation'
    CHECK (kind IN ('admin', 'automation', 'temporary')),
  cidr_whitelist_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cidr_whitelist_json)),
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (kind = 'temporary' OR owner_user_id IS NOT NULL)
) STRICT;

CREATE INDEX idx_docker_credentials_kind ON docker_credentials(kind);
CREATE INDEX idx_docker_credentials_owner ON docker_credentials(owner_user_id);
CREATE INDEX idx_docker_credentials_expires ON docker_credentials(expires_at);
CREATE INDEX idx_docker_credentials_revoked ON docker_credentials(revoked_at);

-- Stores fine-grained Docker bearer scope grants for source credentials.
CREATE TABLE docker_credential_scopes (
  credential_id TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT 'repository'
    CHECK (entity IN ('repository', 'registry')),
  action TEXT NOT NULL
    CHECK (action IN ('pull', 'push', 'delete', 'catalog', 'admin')),
  target TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (credential_id, entity, action, target),
  FOREIGN KEY (credential_id) REFERENCES docker_credentials(id) ON DELETE CASCADE,
  CHECK (length(target) > 0)
) STRICT;

-- Stores short-lived Docker bearer sessions minted from source credentials.
CREATE TABLE docker_bearer_sessions (
  id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  token_prefix TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  token_mask TEXT NOT NULL,
  access_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(access_json)),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (credential_id) REFERENCES docker_credentials(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_docker_bearer_sessions_credential ON docker_bearer_sessions(credential_id);
CREATE INDEX idx_docker_bearer_sessions_expires ON docker_bearer_sessions(expires_at);
CREATE INDEX idx_docker_bearer_sessions_revoked ON docker_bearer_sessions(revoked_at);

-- Stores content-addressed Docker/OCI blob metadata. Blob bytes live in R2.
CREATE TABLE docker_blobs (
  digest TEXT PRIMARY KEY,
  size INTEGER NOT NULL CHECK (size >= 0),
  media_type TEXT,
  r2_key TEXT NOT NULL UNIQUE,
  r2_etag TEXT,
  r2_version TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_pulled_at INTEGER,
  CHECK (
    (
      (length(digest) = 71 AND substr(digest, 1, 7) = 'sha256:')
      OR (length(digest) = 135 AND substr(digest, 1, 7) = 'sha512:')
    )
    AND substr(digest, 8) = lower(substr(digest, 8))
    AND substr(digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
) STRICT;

CREATE INDEX idx_docker_blobs_created ON docker_blobs(created_at);

-- Stores durable upload sessions so chunked Docker pushes can be resumed,
-- cancelled, committed, or garbage-collected independently from final blobs.
CREATE TABLE docker_uploads (
  id TEXT PRIMARY KEY,
  repository_name TEXT NOT NULL,
  credential_id TEXT,
  status TEXT NOT NULL DEFAULT 'started'
    CHECK (status IN ('started', 'receiving', 'committed', 'cancelled', 'failed')),
  r2_key TEXT NOT NULL UNIQUE,
  r2_multipart_upload_id TEXT,
  r2_parts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(r2_parts_json)),
  r2_chunks_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(r2_chunks_json)),
  state_hash TEXT,
  byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (byte_offset >= 0),
  minimum_chunk_bytes INTEGER CHECK (minimum_chunk_bytes IS NULL OR minimum_chunk_bytes >= 0),
  maximum_chunk_bytes INTEGER CHECK (maximum_chunk_bytes IS NULL OR maximum_chunk_bytes >= 0),
  expected_digest TEXT CHECK (
    expected_digest IS NULL
    OR (
      (
        (length(expected_digest) = 71 AND substr(expected_digest, 1, 7) = 'sha256:')
        OR (length(expected_digest) = 135 AND substr(expected_digest, 1, 7) = 'sha512:')
      )
      AND substr(expected_digest, 8) = lower(substr(expected_digest, 8))
      AND substr(expected_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  committed_blob_digest TEXT,
  error_code TEXT,
  error_message TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (credential_id) REFERENCES docker_credentials(id) ON DELETE SET NULL,
  FOREIGN KEY (committed_blob_digest) REFERENCES docker_blobs(digest) ON DELETE SET NULL,
  CHECK (
    minimum_chunk_bytes IS NULL
    OR maximum_chunk_bytes IS NULL
    OR maximum_chunk_bytes >= minimum_chunk_bytes
  )
) STRICT;

CREATE INDEX idx_docker_uploads_repository_status ON docker_uploads(repository_name, status);
CREATE INDEX idx_docker_uploads_expires ON docker_uploads(expires_at);
CREATE INDEX idx_docker_uploads_credential ON docker_uploads(credential_id);

-- Tracks Docker push workflows from first write through blob upload, manifest
-- activation, cancellation, or failure.
CREATE TABLE docker_push_attempts (
  id TEXT PRIMARY KEY,
  repository_name TEXT NOT NULL,
  reference TEXT,
  credential_id TEXT,
  upload_id TEXT,
  status TEXT NOT NULL DEFAULT 'started'
    CHECK (status IN ('started', 'blob_uploaded', 'manifest_active', 'cancelled', 'failed')),
  manifest_digest TEXT CHECK (
    manifest_digest IS NULL
    OR (
      (
        (length(manifest_digest) = 71 AND substr(manifest_digest, 1, 7) = 'sha256:')
        OR (length(manifest_digest) = 135 AND substr(manifest_digest, 1, 7) = 'sha512:')
      )
      AND substr(manifest_digest, 8) = lower(substr(manifest_digest, 8))
      AND substr(manifest_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  error_code TEXT,
  error_message TEXT,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()),
  finished_at INTEGER,
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (credential_id) REFERENCES docker_credentials(id) ON DELETE SET NULL,
  FOREIGN KEY (upload_id) REFERENCES docker_uploads(id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_docker_push_attempts_repository_status ON docker_push_attempts(repository_name, status);
CREATE INDEX idx_docker_push_attempts_credential ON docker_push_attempts(credential_id);

-- Stores Docker/OCI manifest bodies per repository. The composite primary key
-- allows the same digest to appear in multiple repositories when copied.
CREATE TABLE docker_manifests (
  repository_name TEXT NOT NULL,
  digest TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  r2_key TEXT NOT NULL UNIQUE,
  pushed_by_credential_id TEXT,
  push_attempt_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_pulled_at INTEGER,
  deleted_at INTEGER,
  PRIMARY KEY (repository_name, digest),
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (pushed_by_credential_id) REFERENCES docker_credentials(id) ON DELETE SET NULL,
  FOREIGN KEY (push_attempt_id) REFERENCES docker_push_attempts(id) ON DELETE SET NULL,
  CHECK (
    (
      (length(digest) = 71 AND substr(digest, 1, 7) = 'sha256:')
      OR (length(digest) = 135 AND substr(digest, 1, 7) = 'sha512:')
    )
    AND substr(digest, 8) = lower(substr(digest, 8))
    AND substr(digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  CHECK (length(media_type) > 0)
) STRICT;

CREATE INDEX idx_docker_manifests_digest ON docker_manifests(digest);
CREATE INDEX idx_docker_manifests_repository_created ON docker_manifests(repository_name, created_at);
CREATE INDEX idx_docker_manifests_credential ON docker_manifests(pushed_by_credential_id);
CREATE INDEX idx_docker_manifests_deleted ON docker_manifests(deleted_at);

-- Links repositories to blob digests that are visible from that repository.
CREATE TABLE docker_repository_blobs (
  repository_name TEXT NOT NULL,
  blob_digest TEXT NOT NULL,
  linked_by_credential_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (repository_name, blob_digest),
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (blob_digest) REFERENCES docker_blobs(digest) ON DELETE CASCADE,
  FOREIGN KEY (linked_by_credential_id) REFERENCES docker_credentials(id) ON DELETE SET NULL
) STRICT;

CREATE INDEX idx_docker_repository_blobs_blob ON docker_repository_blobs(blob_digest);
CREATE INDEX idx_docker_repository_blobs_credential ON docker_repository_blobs(linked_by_credential_id);

-- Links manifests to descriptor digests, including blobs and child manifests.
CREATE TABLE docker_manifest_descriptors (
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
  PRIMARY KEY (repository_name, manifest_digest, target_kind, target_digest, position),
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

-- Stores mutable Docker tag pointers to manifests in the same repository.
CREATE TABLE docker_tags (
  repository_name TEXT NOT NULL,
  tag TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (repository_name, tag),
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (repository_name, manifest_digest)
    REFERENCES docker_manifests(repository_name, digest) ON DELETE CASCADE,
  CHECK (length(tag) BETWEEN 1 AND 128),
  CHECK (tag NOT LIKE '%/%' AND tag NOT LIKE '%:%')
) STRICT;

CREATE INDEX idx_docker_tags_manifest ON docker_tags(repository_name, manifest_digest);

-- Package versions submitted with `npm publish --stage` and waiting for a
-- maintainer to approve them. The validated publish document and its tarball
-- live in R2 until approval runs the normal publish activation. Staging the
-- first version of a package does not create the package, so there is no
-- foreign key to npm_packages.
CREATE TABLE npm_staged_versions (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  tag TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('public', 'private')),
  shasum TEXT NOT NULL,
  document_r2_key TEXT NOT NULL UNIQUE,
  tarball_r2_key TEXT NOT NULL UNIQUE,
  staged_by_token_id TEXT REFERENCES npm_tokens(id) ON DELETE SET NULL,
  actor_label TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'automation')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (package_name, version)
) STRICT;

-- Supports listing staged versions newest first, optionally by package.
CREATE INDEX idx_npm_staged_versions_package_created ON npm_staged_versions(package_name, created_at);
CREATE INDEX idx_npm_staged_versions_created ON npm_staged_versions(created_at);
