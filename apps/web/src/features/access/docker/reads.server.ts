import type {
  DockerGrantAccess,
  DockerGrantTarget,
  DockerViewer,
} from '@/server/services/docker-repository-grants.service.ts';
import type { DatabaseClient } from '@tarlane/db/d1';

import { INPUT_LIMITS } from '@/input-limits.ts';
import { requireAdminOrSelf } from '@/server/auth/roles.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { WebConfig } from '@/server/runtime/config.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import {
  canManageDockerGrantTarget,
  DOCKER_NAMESPACE_PATTERN,
  DockerGrants,
  namespaceOfDockerRepository,
  repositoryRoleFromAccess,
} from '@/server/services/docker-repository-grants.service.ts';
import { maxLengthCheck } from '@/shared/form-schemas.ts';
import {
  dockerRepositories,
  dockerRepositoryGrants,
  dockerRepositoryRoles,
  users,
} from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { parseRepositoryName } from '@tarlane/oci';
import { Effect, Schema, SchemaTransformation } from 'effect';

import type { DockerGrantCandidate, DockerRepositoryGrant, MyDockerAccess } from './model.ts';

/**
 * Cache header for responses that carry per-user grant data.
 */
const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';

/**
 * Trims a string before the checks that follow, as zod's `.trim()` did.
 */
const TrimmedString = Schema.String.pipe(Schema.decode(SchemaTransformation.trim()));

/**
 * A trimmed, non-empty identifier.
 */
const TrimmedId = TrimmedString.check(Schema.isMinLength(1));

/**
 * Request schema for a repository name.
 */
const RepositoryNameSchema = TrimmedString.check(
  Schema.makeFilter(
    (value: string) => parseRepositoryName(value) !== null || 'Invalid Docker repository name',
  ),
);

/**
 * Longest namespace accepted: a credential target for the whole namespace, `<namespace>/*`, still
 * fits the target limit.
 */
const MAX_NAMESPACE_LENGTH = INPUT_LIMITS.target - '/*'.length;

/**
 * Request schema for a namespace: trimmed, lowercased, and one valid path component.
 */
const NamespaceSchema = TrimmedString.pipe(Schema.decode(SchemaTransformation.toLowerCase())).check(
  Schema.isPattern(DOCKER_NAMESPACE_PATTERN, {
    message:
      'Namespaces may contain lowercase letters and digits separated by single dots, ' +
      'underscores, or dashes.',
  }),
  maxLengthCheck('Namespace', MAX_NAMESPACE_LENGTH),
);

/**
 * Request schema for a Docker repository role.
 */
const RoleSchema = Schema.Literals(dockerRepositoryRoles);

/**
 * Request schema for listing grants that cover a repository.
 */
const RepositoryGrantsSchema = Schema.Struct({
  /**
   * Docker repository name.
   */
  repository: RepositoryNameSchema,
});

/**
 * Request schema for listing grants of a namespace.
 */
const NamespaceGrantsSchema = Schema.Struct({
  /**
   * Lowercase Docker namespace segment.
   */
  namespace: NamespaceSchema,
});

/**
 * Request schema for listing grants held by a user.
 */
const UserGrantsSchema = Schema.Struct({
  /**
   * Internal user id.
   */
  userId: TrimmedId,
});

/**
 * Request schema for creating a grant on exactly one target.
 */
export const CreateGrantSchema = Schema.Struct({
  /**
   * Recipient member user id.
   */
  userId: TrimmedId,

  /**
   * Target Docker repository name, or null/omitted for namespace grants.
   */
  repositoryName: Schema.optional(Schema.NullOr(RepositoryNameSchema)),

  /**
   * Target Docker namespace, or null/omitted for repository grants.
   */
  namespace: Schema.optional(Schema.NullOr(NamespaceSchema)),

  /**
   * Role granted on the repository or namespace.
   */
  role: RoleSchema,
}).check(
  Schema.makeFilter((value) => {
    const hasRepository = value.repositoryName !== null && value.repositoryName !== undefined;
    const hasNamespace = value.namespace !== null && value.namespace !== undefined;
    return hasRepository !== hasNamespace || 'Choose either a repository or a namespace.';
  }),
);

/**
 * Request schema for changing the role of a grant.
 */
export const UpdateGrantRoleSchema = Schema.Struct({
  /**
   * Grant identifier.
   */
  grantId: TrimmedId,

  /**
   * New role for the grant.
   */
  role: RoleSchema,
});

/**
 * Request schema for deleting a grant.
 */
export const DeleteGrantSchema = Schema.Struct({
  /**
   * Grant identifier.
   */
  grantId: TrimmedId,
});

/**
 * Selects grant rows joined with member details.
 */
export function selectGrants(client: DatabaseClient, suffix: Sql.Fragment = sql``) {
  return Sql.rows(
    {
      id: dockerRepositoryGrants.fields.id,
      userId: dockerRepositoryGrants.fields.userId,
      userEmail: users.fields.email,
      userDisplayName: users.fields.displayName,
      userRole: users.fields.role,
      repositoryName: dockerRepositoryGrants.fields.repositoryName,
      namespace: dockerRepositoryGrants.fields.namespace,
      role: dockerRepositoryGrants.fields.role,
      createdAt: dockerRepositoryGrants.fields.createdAt,
    },
    client`SELECT "docker_repository_grants"."id",
  "docker_repository_grants"."user_id" AS "userId",
  "users"."email" AS "userEmail",
  "users"."display_name" AS "userDisplayName",
  "users"."role" AS "userRole",
  "docker_repository_grants"."repository_name" AS "repositoryName",
  "docker_repository_grants"."namespace",
  "docker_repository_grants"."role",
  "docker_repository_grants"."created_at" AS "createdAt"
FROM "docker_repository_grants"
INNER JOIN "users" ON "users"."id" = "docker_repository_grants"."user_id" ${suffix}`,
  );
}

/**
 * Raw grant row returned by {@link selectGrants}.
 */
type SelectedDockerGrantRow = Effect.Success<ReturnType<typeof selectGrants>>[number];

/**
 * Builds the grant target of a stored grant row.
 */
export function targetOf(row: {
  repositoryName: string | null;
  namespace: string | null;
}): DockerGrantTarget {
  return row.repositoryName === null
    ? { namespace: row.namespace ?? '' }
    : { repositoryName: row.repositoryName };
}

/**
 * Adds the per-row management flag for the viewer.
 */
function withManageFlag(
  rows: ReadonlyArray<SelectedDockerGrantRow>,
  viewer: DockerViewer,
  access: DockerGrantAccess,
): Array<DockerRepositoryGrant> {
  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    userEmail: row.userEmail,
    userDisplayName: row.userDisplayName,
    userRole: row.userRole,
    repositoryName: row.repositoryName,
    namespace: row.namespace,
    role: row.role,
    createdAt: row.createdAt,
    canManage: canManageDockerGrantTarget(viewer, access, targetOf(row)),
  }));
}

/**
 * Loads the viewer's grants only when row management flags are needed.
 */
const viewerAccess = Effect.fnUntraced(function* (viewer: DockerViewer) {
  const grants = yield* DockerGrants;
  return viewer.role === 'admin'
    ? ({ repositories: new Map(), namespaces: new Map() } satisfies DockerGrantAccess)
    : yield* grants.loadAccess(viewer.id);
});

/**
 * Compares two strings using standard code-unit order for stable sorting.
 */
function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }

  return left > right ? 1 : 0;
}

/**
 * Lists the members who can push to a repository, directly or through its namespace.
 *
 * Any signed-in user may ask; the response is marked private.
 */
export const getRepositoryDockerGrantsHandler = Effect.fn(
  'dockerGrants.getRepositoryDockerGrantsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(RepositoryGrantsSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
  const namespace = namespaceOfDockerRepository(data.repository);
  const rows = yield* db('dockerRepositoryGrants.listForRepository', (client) =>
    selectGrants(
      client,
      sql`WHERE ${
        namespace === null
          ? sql`"docker_repository_grants"."repository_name" = ${data.repository}`
          : Sql.or(
              sql`"docker_repository_grants"."repository_name" = ${data.repository}`,
              sql`"docker_repository_grants"."namespace" = ${namespace}`,
            )
      } ORDER BY "users"."email" ASC, "docker_repository_grants"."id" ASC`,
    ),
  );
  return withManageFlag(rows, viewer, yield* viewerAccess(viewer));
});

/**
 * Lists the members holding a namespace grant.
 *
 * Any signed-in user may ask; the response is marked private.
 */
export const getNamespaceDockerGrantsHandler = Effect.fn(
  'dockerGrants.getNamespaceDockerGrantsHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(NamespaceGrantsSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
  const rows = yield* db('dockerRepositoryGrants.listForNamespace', (client) =>
    selectGrants(
      client,
      sql`WHERE "docker_repository_grants"."namespace" = ${data.namespace} ORDER BY "users"."email" ASC, "docker_repository_grants"."id" ASC`,
    ),
  );
  return withManageFlag(rows, viewer, yield* viewerAccess(viewer));
});

/**
 * Lists the grants held by one user.
 *
 * Guarded by the administrator-or-self check, which runs before the response header is set and
 * before any query.
 */
export const getUserDockerGrantsHandler = Effect.fn('dockerGrants.getUserDockerGrantsHandler')(
  function* (input: unknown) {
    const data = yield* decodeInput(UserGrantsSchema)(input);
    const viewer = yield* (yield* CurrentUser).required;
    yield* requireAdminOrSelf(viewer, data.userId);
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const rows = yield* db('dockerRepositoryGrants.listForMember', (client) =>
      selectGrants(
        client,
        sql`WHERE "docker_repository_grants"."user_id" = ${data.userId} ORDER BY "docker_repository_grants"."namespace" ASC, "docker_repository_grants"."repository_name" ASC, "docker_repository_grants"."id" ASC`,
      ),
    );
    return withManageFlag(rows, viewer, yield* viewerAccess(viewer));
  },
);

/**
 * Loads the Docker access of the signed-in user.
 *
 * Any signed-in user may ask for their own access.
 */
export const getMyDockerAccessHandler = Effect.fn('dockerGrants.getMyDockerAccessHandler')(
  function* () {
    const viewer = yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
    const access = yield* (yield* DockerGrants).loadAccess(viewer.id);
    const covered = new Set(access.repositories.keys());
    if (access.namespaces.size > 0) {
      const names = yield* Effect.forEach(
        Sql.chunk([...access.namespaces.keys()], Sql.rowsPerStatement(1)),
        (namespaces) =>
          db('dockerRepositories.listNames', (client) =>
            Sql.rows(
              { name: dockerRepositories.fields.name },
              client`SELECT "docker_repositories"."name"
FROM "docker_repositories"
WHERE "docker_repositories"."namespace" IN ${Sql.list(namespaces)}`,
            ),
          ),
        { concurrency: 1 },
      );
      for (const row of names.flat()) {
        if (repositoryRoleFromAccess(access, row.name) !== null) {
          covered.add(row.name);
        }
      }
    }

    return {
      repositories: [...access.repositories.keys()].toSorted(compareStrings),
      namespaces: [...access.namespaces.keys()].toSorted(compareStrings),
      coveredRepositories: [...covered].toSorted(compareStrings),
      deleteEnabled: (yield* WebConfig).dockerDeleteEnabled,
    } satisfies MyDockerAccess;
  },
);

/**
 * Lists members without a direct grant on a repository, for the add-member picker.
 *
 * Guarded by the manage check (administrators and owners of the repository), which runs before the
 * response header is set and before any member is read.
 */
export const getDockerGrantCandidatesHandler = Effect.fn(
  'dockerGrants.getDockerGrantCandidatesHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(RepositoryGrantsSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* DockerGrants).assertCanManage(viewer, { repositoryName: data.repository });
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE_CACHE_CONTROL);
  const granted = yield* db('dockerRepositoryGrants.listForCandidates', (client) =>
    Sql.rows(
      { userId: dockerRepositoryGrants.fields.userId },
      client`SELECT "docker_repository_grants"."user_id" AS "userId"
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."repository_name" = ${data.repository}`,
    ),
  );
  const taken = new Set(granted.map((row) => row.userId));
  const members = yield* db('users.listMembers', (client) =>
    Sql.rows(
      {
        id: users.fields.id,
        email: users.fields.email,
        displayName: users.fields.displayName,
      },
      client`SELECT "users"."id", "users"."email", "users"."display_name" AS "displayName"
FROM "users"
WHERE "users"."role" = ${'member'}
ORDER BY "users"."email" ASC`,
    ),
  );
  // Non-administrators cannot grant access to themselves, so they are never offered as recipients.
  return members.filter(
    (member) => !taken.has(member.id) && (viewer.role === 'admin' || member.id !== viewer.id),
  ) satisfies Array<DockerGrantCandidate>;
});
