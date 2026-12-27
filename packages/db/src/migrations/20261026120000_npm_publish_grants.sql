-- Package roles granted to dashboard members, for one package or for every
-- package in an organization's scope. Maintainers publish and manage the
-- package; owners also manage who has access and the package's settings.
-- Administrators act everywhere without grants; member-owned tokens can only
-- publish and manage packages covered by a grant their owner currently holds.
CREATE TABLE npm_publish_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  package_name TEXT,
  organization_id TEXT,
  role TEXT NOT NULL DEFAULT 'maintainer'
    CONSTRAINT npm_publish_grants_role_check CHECK (role IN ('maintainer', 'owner')),
  granted_by_user_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CONSTRAINT npm_publish_grants_target_check CHECK ((package_name IS NULL) <> (organization_id IS NULL)),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (package_name) REFERENCES npm_packages(name) ON DELETE CASCADE,
  FOREIGN KEY (organization_id) REFERENCES npm_organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (granted_by_user_id) REFERENCES users(id) ON DELETE SET NULL
) STRICT;

CREATE UNIQUE INDEX idx_npm_publish_grants_user_package ON npm_publish_grants (user_id, package_name)
  WHERE package_name IS NOT NULL;
CREATE UNIQUE INDEX idx_npm_publish_grants_user_organization ON npm_publish_grants (user_id, organization_id)
  WHERE organization_id IS NOT NULL;
CREATE INDEX idx_npm_publish_grants_package ON npm_publish_grants (package_name);
CREATE INDEX idx_npm_publish_grants_organization ON npm_publish_grants (organization_id);
