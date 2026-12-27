-- npm compatibility, security, and feature additions for the npm registry.
PRAGMA defer_foreign_keys = on;

-- npm names scoped tarball attachments `@scope/pkg-1.0.0.tgz`, while npmjs
-- serves them as `pkg-1.0.0.tgz`. Attachments are stored under the unscoped
-- filename so npmjs-style tarball URLs resolve.
UPDATE npm_attachments
SET attachment_name = substr(attachment_name, instr(package_name, '/') + 1)
WHERE package_name GLOB '@*/*'
  AND substr(attachment_name, 1, instr(package_name, '/')) = substr(package_name, 1, instr(package_name, '/'));

-- Publish policy set by `npm access set mfa=...`. This registry has no
-- interactive 2FA, so requiring it means only trusted publishing (OIDC) may
-- publish, unless automation tokens are allowed to override the requirement.
ALTER TABLE npm_packages ADD COLUMN publish_requires_tfa INTEGER NOT NULL DEFAULT 0
  CHECK (publish_requires_tfa IN (0, 1));
ALTER TABLE npm_packages ADD COLUMN automation_token_overrides_tfa INTEGER NOT NULL DEFAULT 0
  CHECK (automation_token_overrides_tfa IN (0, 1));

-- ECDSA registry signature over `<name>@<version>:<integrity>`, served as
-- `dist.signatures` and verified by `npm audit signatures`.
ALTER TABLE npm_package_versions ADD COLUMN registry_signature TEXT;
ALTER TABLE npm_package_versions ADD COLUMN registry_signature_key_id TEXT;

-- `hasInstallScript` used to be taken from the publish document. Recompute it
-- from the stored scripts so a publisher cannot hide install scripts.
UPDATE npm_package_versions
SET abbreviated_manifest_json = json_remove(abbreviated_manifest_json, '$.hasInstallScript')
WHERE json_valid(abbreviated_manifest_json)
  AND json_type(abbreviated_manifest_json, '$.hasInstallScript') IS NOT NULL
  AND json_type(abbreviated_manifest_json, '$.hasInstallScript') <> 'true';
UPDATE npm_package_versions
SET abbreviated_manifest_json = json_set(abbreviated_manifest_json, '$.hasInstallScript', json('true'))
WHERE json_valid(abbreviated_manifest_json)
  AND json_valid(manifest_json)
  AND (
    json_type(manifest_json, '$.scripts.preinstall') IS NOT NULL
    OR json_type(manifest_json, '$.scripts.install') IS NOT NULL
    OR json_type(manifest_json, '$.scripts.postinstall') IS NOT NULL
  );

-- Search indexes the package's latest version only, so results, totals, and
-- pagination are per package.
DELETE FROM npm_search_tokens
WHERE EXISTS (
  SELECT 1
  FROM npm_packages
  WHERE npm_packages.name = npm_search_tokens.package_name
    AND npm_packages.latest_version IS NOT NULL
    AND npm_packages.latest_version <> npm_search_tokens.version
);

-- Upstream registries can be limited to a list of scopes (`@acme`). An empty
-- list keeps the upstream available for every package.
ALTER TABLE npm_upstream_registries ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(scopes_json) AND json_type(scopes_json) = 'array');

-- Trusted publishers gain CircleCI and npm's per-configuration permissions.
-- Rebuilding the table cascades into OIDC sessions, so they are kept aside
-- and restored afterwards.
CREATE TABLE npm_oidc_sessions_backup AS SELECT * FROM npm_oidc_sessions;

CREATE TABLE npm_trusted_publishers_new (
  id TEXT PRIMARY KEY,
  package_name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'github'
    CONSTRAINT npm_trusted_publishers_provider_check CHECK (provider IN ('github', 'gitlab', 'circleci')),
  claims_json TEXT NOT NULL
    CONSTRAINT npm_trusted_publishers_claims_json_check CHECK (json_valid(claims_json)),
  permissions_json TEXT NOT NULL DEFAULT '["createPackage","createStagedPackage"]'
    CONSTRAINT npm_trusted_publishers_permissions_json_check
      CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array'),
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

INSERT INTO npm_trusted_publishers_new (
  id, package_name, provider, claims_json, repository_owner, repository_name, repository_id,
  repository_owner_id, workflow_filename, workflow_ref, environment, branch_pattern, audience,
  enabled, created_by_token_id, created_at, updated_at
)
SELECT
  id, package_name, provider, claims_json, repository_owner, repository_name, repository_id,
  repository_owner_id, workflow_filename, workflow_ref, environment, branch_pattern, audience,
  enabled, created_by_token_id, created_at, updated_at
FROM npm_trusted_publishers;

DROP TABLE npm_trusted_publishers;
ALTER TABLE npm_trusted_publishers_new RENAME TO npm_trusted_publishers;

CREATE INDEX idx_npm_trusted_publishers_package ON npm_trusted_publishers(package_name, enabled);
CREATE INDEX idx_npm_trusted_publishers_repo ON npm_trusted_publishers(provider, repository_owner, repository_name);
CREATE INDEX idx_npm_trusted_publishers_repo_ids
ON npm_trusted_publishers (provider, repository_owner_id, repository_id);
CREATE INDEX idx_npm_trusted_publishers_provider_package ON npm_trusted_publishers(provider, package_name, enabled);
CREATE UNIQUE INDEX idx_npm_trusted_publishers_identity ON npm_trusted_publishers(
  package_name,
  provider,
  claims_json
);

INSERT INTO npm_oidc_sessions SELECT * FROM npm_oidc_sessions_backup
WHERE token_id NOT IN (SELECT token_id FROM npm_oidc_sessions);
DROP TABLE npm_oidc_sessions_backup;

CREATE TABLE npm_oidc_replay_nonces_new (
  provider TEXT NOT NULL
    CONSTRAINT npm_oidc_replay_nonces_provider_check CHECK (provider IN ('github', 'gitlab', 'circleci')),
  issuer TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  jti_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, issuer, subject_hash, jti_hash)
) STRICT;
INSERT INTO npm_oidc_replay_nonces_new SELECT * FROM npm_oidc_replay_nonces;
DROP TABLE npm_oidc_replay_nonces;
ALTER TABLE npm_oidc_replay_nonces_new RENAME TO npm_oidc_replay_nonces;
CREATE INDEX idx_npm_oidc_replay_nonces_expires ON npm_oidc_replay_nonces(expires_at);

-- CouchDB-style change feed: one row per package metadata revision, written by
-- triggers so every mutation path is captured. Served from `/_changes`.
CREATE TABLE npm_package_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  package_name TEXT NOT NULL,
  metadata_rev TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

-- Supports pruning old change rows.
CREATE INDEX idx_npm_package_changes_created ON npm_package_changes(created_at);

-- Existing registries need an initial snapshot for mirrors starting at zero.
-- Insert before the hook cursor is initialized so upgrades do not send old
-- packages as fresh webhook events.
INSERT INTO npm_package_changes (package_name, metadata_rev)
SELECT name, metadata_rev FROM npm_packages ORDER BY name;

CREATE TRIGGER npm_packages_changes_insert
AFTER INSERT ON npm_packages
FOR EACH ROW
BEGIN
  INSERT INTO npm_package_changes (package_name, metadata_rev) VALUES (NEW.name, NEW.metadata_rev);
END;

CREATE TRIGGER npm_packages_changes_update
AFTER UPDATE OF metadata_rev ON npm_packages
FOR EACH ROW
WHEN NEW.metadata_rev IS NOT OLD.metadata_rev
BEGIN
  INSERT INTO npm_package_changes (package_name, metadata_rev) VALUES (NEW.name, NEW.metadata_rev);
END;

CREATE TRIGGER npm_packages_changes_delete
AFTER DELETE ON npm_packages
FOR EACH ROW
BEGIN
  INSERT INTO npm_package_changes (package_name, metadata_rev, deleted) VALUES (OLD.name, OLD.metadata_rev, 1);
END;

-- npm hooks (npm's hooks API): webhook endpoints notified when a package or
-- any package in a scope changes. Secrets are kept to sign deliveries.
CREATE TABLE npm_hooks (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('package', 'scope')),
  name TEXT NOT NULL CHECK (length(name) > 0),
  endpoint TEXT NOT NULL CHECK (endpoint GLOB 'https://*' OR endpoint GLOB 'http://*'),
  secret TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_by_token_id TEXT REFERENCES npm_tokens(id) ON DELETE SET NULL,
  last_delivery_at INTEGER,
  last_response_code INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

-- Supports finding hooks to deliver for a package or scope.
CREATE INDEX idx_npm_hooks_target ON npm_hooks(type, name);

-- Supports listing a user's hooks.
CREATE INDEX idx_npm_hooks_owner ON npm_hooks(owner_user_id);

-- Change feed position up to which hook deliveries have been dispatched. A
-- dispatcher claims a range by moving the cursor with compare-and-swap.
CREATE TABLE npm_hook_cursor (
  id TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

INSERT INTO npm_hook_cursor (id, last_seq) SELECT 'default', coalesce(max(seq), 0) FROM npm_package_changes;
