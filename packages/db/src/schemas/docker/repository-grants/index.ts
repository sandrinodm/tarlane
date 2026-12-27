import { Schema } from 'effect';

import { table } from '../../shared.ts';

/**
 * Docker repository roles a member can hold.
 *
 * Maintainers push and delete; owners also manage who has access.
 */
export const dockerRepositoryRoles = ['maintainer', 'owner'] as const;

/**
 * Docker repository role a member holds through a grant.
 */
export type DockerRepositoryRole = (typeof dockerRepositoryRoles)[number];

/**
 * Docker repository roles granted to dashboard members.
 *
 * Each row covers either one repository or every repository in a namespace (the first path segment,
 * so `team` covers `team/*`). Administrators act everywhere without grants; credentials owned by a
 * member can only push and delete where their owner holds a grant at request time.
 */
export const dockerRepositoryGrants = table(
  'docker_repository_grants',
  {
    /**
     * Stable grant identifier.
     */
    id: Schema.String,

    /**
     * Member receiving the role; grants are removed with the user.
     */
    userId: Schema.String,

    /**
     * Repository covered by a repository grant; null for namespace grants.
     */
    repositoryName: Schema.NullOr(Schema.String),

    /**
     * Namespace covered by a namespace grant (first path segment); null for repository grants.
     */
    namespace: Schema.NullOr(Schema.String),

    /**
     * Role on the covered repositories: `maintainer` pushes and deletes, and `owner` also manages
     * access.
     */
    role: Schema.Literals(dockerRepositoryRoles),

    /**
     * Administrator or owner who created the grant, kept for review after that user is removed.
     */
    grantedByUserId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the grant was created.
     */
    createdAt: Schema.Int,
  },
  ['role', 'createdAt'],
);
