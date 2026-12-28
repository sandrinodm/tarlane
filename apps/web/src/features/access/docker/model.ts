import type { DockerRepositoryRole } from '@tarlane/db';

/**
 * One Docker repository grant with the member and target it connects.
 */
export type DockerRepositoryGrant = {
  /**
   * Stable grant identifier.
   */
  id: string;

  /**
   * Member holding the role.
   */
  userId: string;

  /**
   * Email address of the member.
   */
  userEmail: string;

  /**
   * Display name of the member, when set.
   */
  userDisplayName: string | null;

  /**
   * Dashboard role of the member.
   */
  userRole: 'admin' | 'member';

  /**
   * Repository covered by a repository grant; null for namespace grants.
   */
  repositoryName: string | null;

  /**
   * Namespace covered by a namespace grant; null for repository grants.
   */
  namespace: string | null;

  /**
   * Role the member holds on the covered repositories.
   */
  role: DockerRepositoryRole;

  /**
   * Unix timestamp for when the grant was created.
   */
  createdAt: number;

  /**
   * Whether the signed-in user may change or remove this grant.
   */
  canManage: boolean;
};

/**
 * Docker access held by the signed-in user, for token forms.
 */
export type MyDockerAccess = {
  /**
   * Repositories covered by direct repository grants.
   */
  repositories: Array<string>;

  /**
   * Namespaces covered by namespace grants.
   */
  namespaces: Array<string>;

  /**
   * Existing repositories covered by either kind of grant, sorted by name.
   */
  coveredRepositories: Array<string>;

  /**
   * Whether the registry accepts deletes (`DOCKER_ENABLE_DELETE`).
   */
  deleteEnabled: boolean;
};

/**
 * A member who can still be given a role on a repository.
 */
export type DockerGrantCandidate = {
  /**
   * Dashboard user identifier.
   */
  id: string;

  /**
   * Email address of the member.
   */
  email: string;

  /**
   * Display name of the member, when set.
   */
  displayName: string | null;
};

/**
 * Result of creating a Docker repository grant.
 */
export type CreateDockerRepositoryGrantResult = {
  /**
   * Identifier of the new or already existing grant.
   */
  id: string;

  /**
   * False when the member already held a grant on this target.
   */
  created: boolean;
};
