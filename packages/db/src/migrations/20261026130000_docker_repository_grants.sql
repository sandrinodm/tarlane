-- Docker repository roles granted to dashboard members, for one repository or for
-- every repository in a namespace (the first path segment, e.g. `team` covers
-- `team/*`). Maintainers push and delete; owners also manage who has access.
-- Administrators act everywhere without grants; member-owned credentials can
-- only push and delete in repositories covered by a grant their owner holds.
CREATE TABLE docker_repository_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  repository_name TEXT,
  namespace TEXT,
  role TEXT NOT NULL DEFAULT 'maintainer'
    CONSTRAINT docker_repository_grants_role_check CHECK (role IN ('maintainer', 'owner')),
  granted_by_user_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CONSTRAINT docker_repository_grants_target_check CHECK ((repository_name IS NULL) <> (namespace IS NULL)),
  CONSTRAINT docker_repository_grants_namespace_check CHECK (
    namespace IS NULL
    OR (
      length(namespace) BETWEEN 1 AND 255
      AND namespace NOT GLOB '*[^a-z0-9._-]*'
      AND namespace NOT GLOB '[._-]*'
      AND namespace NOT GLOB '*[._-]'
      AND namespace NOT GLOB '*.[._-]*'
      AND namespace NOT GLOB '*_[.-]*'
      AND namespace NOT GLOB '*-[._]*'
      AND namespace NOT GLOB '*___*'
    )
  ),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (repository_name) REFERENCES docker_repositories(name) ON DELETE CASCADE,
  FOREIGN KEY (granted_by_user_id) REFERENCES users(id) ON DELETE SET NULL
) STRICT;

CREATE UNIQUE INDEX idx_docker_repository_grants_user_repository ON docker_repository_grants (user_id, repository_name)
  WHERE repository_name IS NOT NULL;
CREATE UNIQUE INDEX idx_docker_repository_grants_user_namespace ON docker_repository_grants (user_id, namespace)
  WHERE namespace IS NOT NULL;
CREATE INDEX idx_docker_repository_grants_repository ON docker_repository_grants (repository_name);
CREATE INDEX idx_docker_repository_grants_namespace ON docker_repository_grants (namespace);
