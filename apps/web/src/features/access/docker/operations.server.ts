import type { DockerGrantTarget } from '@/server/services/docker-repository-grants.service.ts';

import { prefixedId } from '@/server/ids.server.ts';
import { decodeInput } from '@/server/runtime/bridge.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import {
  DOCKER_GRANT_INVALID_MEMBER_MESSAGE,
  DOCKER_GRANT_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_USER_NOT_FOUND_MESSAGE,
  dockerGrantConflictMessage,
  DockerGrantError,
  DockerGrants,
  dockerManageAccessMessage,
  requireNotSelfGrant,
} from '@/server/services/docker-repository-grants.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { dockerRepositories, dockerRepositoryGrants, users } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { CreateDockerRepositoryGrantResult } from './model.ts';

import {
  CreateGrantSchema,
  DeleteGrantSchema,
  getDockerGrantCandidatesHandler,
  getMyDockerAccessHandler,
  getNamespaceDockerGrantsHandler,
  getRepositoryDockerGrantsHandler,
  getUserDockerGrantsHandler,
  selectGrants,
  targetOf,
  UpdateGrantRoleSchema,
} from './reads.server.ts';
import {
  isDockerGuardViolation,
  liveDockerActor,
  runCreateDockerGrantBatch,
  runDeleteDockerGrantBatch,
  runUpdateDockerGrantBatch,
} from './writes.server.ts';

export {
  getDockerGrantCandidatesHandler,
  getMyDockerAccessHandler,
  getNamespaceDockerGrantsHandler,
  getRepositoryDockerGrantsHandler,
  getUserDockerGrantsHandler,
};

/**
 * Looks up and validates the member and optional repository targeted by a new Docker grant.
 */
const loadDockerGrantMember = Effect.fnUntraced(function* (
  userId: string,
  repositoryName: string | null,
) {
  const member = yield* db('users.findMember', (client) =>
    Sql.first(
      { id: users.fields.id, email: users.fields.email, role: users.fields.role },
      client`SELECT "users"."id", "users"."email", "users"."role"
FROM "users"
WHERE "users"."id" = ${userId}`,
    ),
  );
  if (member === undefined) {
    return yield* new DockerGrantError({
      reason: 'not_found',
      message: DOCKER_GRANT_USER_NOT_FOUND_MESSAGE,
    });
  }

  if (member.role !== 'member') {
    return yield* new DockerGrantError({
      reason: 'invalid_member',
      message: DOCKER_GRANT_INVALID_MEMBER_MESSAGE,
    });
  }

  if (repositoryName !== null) {
    const row = yield* db('dockerRepositories.findName', (client) =>
      Sql.first(
        { name: dockerRepositories.fields.name },
        client`SELECT "docker_repositories"."name"
FROM "docker_repositories"
WHERE "docker_repositories"."name" = ${repositoryName}`,
      ),
    );
    if (row === undefined) {
      return yield* new DockerGrantError({
        reason: 'not_found',
        message: DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE,
      });
    }
  }

  return member;
});

/**
 * Resolves an already stored Docker grant: matching role is idempotent, differing role conflicts.
 */
const resolveExistingDockerGrant = Effect.fnUntraced(function* (input: {
  readonly member: { readonly id: string; readonly email: string };
  readonly repositoryName: string | null;
  readonly namespace: string | null;
  readonly role: typeof CreateGrantSchema.Type.role;
}) {
  const { member, repositoryName, namespace, role } = input;
  const existing = yield* db('dockerRepositoryGrants.findForMember', (client) =>
    Sql.first(
      {
        id: dockerRepositoryGrants.fields.id,
        role: dockerRepositoryGrants.fields.role,
      },
      client`SELECT "docker_repository_grants"."id", "docker_repository_grants"."role"
FROM "docker_repository_grants"
WHERE ${Sql.and(
        sql`"docker_repository_grants"."user_id" = ${member.id}`,
        repositoryName === null
          ? sql`"docker_repository_grants"."namespace" = ${namespace ?? ''}`
          : sql`"docker_repository_grants"."repository_name" = ${repositoryName}`,
      )}`,
    ),
  );
  if (existing === undefined) {
    return null;
  }

  if (existing.role !== role) {
    return yield* new DockerGrantError({
      reason: 'conflict',
      message: dockerGrantConflictMessage(member.email, existing.role),
    });
  }

  return { id: existing.id, created: false } satisfies CreateDockerRepositoryGrantResult;
});

/**
 * Gives a member a role on a repository or namespace.
 *
 * Guarded by the manage check (administrators and owners of the target) and the self-grant check,
 * both before the member or repository is read.
 */
export const createDockerRepositoryGrantHandler = Effect.fn(
  'dockerGrants.createDockerRepositoryGrantHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(CreateGrantSchema)(input);
  const actor = yield* (yield* CurrentUser).required;
  const grants = yield* DockerGrants;
  const repositoryName = data.repositoryName ?? null;
  const namespace = data.namespace ?? null;
  const target: DockerGrantTarget =
    repositoryName === null ? { namespace: namespace ?? '' } : { repositoryName };
  yield* grants.assertCanManage(actor, target);
  yield* requireNotSelfGrant(actor, data.userId, { from: null, to: data.role });

  const member = yield* loadDockerGrantMember(data.userId, repositoryName);
  const existingInput = { member, repositoryName, namespace, role: data.role };
  const found = yield* resolveExistingDockerGrant(existingInput);
  if (found !== null) {
    return found;
  }

  const id = yield* prefixedId('dgr');
  const now = yield* nowSeconds;
  const auditId = yield* prefixedId('evt');
  return yield* runCreateDockerGrantBatch({
    id,
    auditId,
    now,
    actor,
    member,
    repositoryName,
    namespace,
    role: data.role,
  }).pipe(
    Effect.as({ id, created: true } satisfies CreateDockerRepositoryGrantResult),
    // Any failure may mean a precondition guard tripped or a concurrent request inserted the grant
    // between the lookup and the batch: re-check authority, member role, and existing row.
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (isDockerGuardViolation(error)) {
          const liveActor = yield* liveDockerActor(actor.id);
          yield* grants.assertCanManage(liveActor, target);
          yield* loadDockerGrantMember(data.userId, repositoryName);
          return yield* new DockerGrantError({
            reason: 'access_required',
            message: dockerManageAccessMessage(target),
          });
        }

        const raced = yield* resolveExistingDockerGrant(existingInput);
        if (raced === null) {
          return yield* Effect.die(error);
        }

        return raced;
      }),
    ),
  );
});

/**
 * Changes the role of a grant. No change is not audited.
 *
 * The grant is read first (a missing grant is reported to any signed-in user), then guarded by the
 * manage check (administrators and owners of the target) and the self-grant check, before anything
 * is written.
 */
export const updateDockerRepositoryGrantRoleHandler = Effect.fn(
  'dockerGrants.updateDockerRepositoryGrantRoleHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(UpdateGrantRoleSchema)(input);
  const actor = yield* (yield* CurrentUser).required;
  const grants = yield* DockerGrants;
  const grant = yield* db('dockerRepositoryGrants.findById', (client) =>
    Effect.map(
      selectGrants(client, sql`WHERE "docker_repository_grants"."id" = ${data.grantId}`),
      (result) => result[0],
    ),
  );
  if (grant === undefined) {
    return yield* new DockerGrantError({
      reason: 'not_found',
      message: DOCKER_GRANT_NOT_FOUND_MESSAGE,
    });
  }

  yield* grants.assertCanManage(actor, targetOf(grant));
  yield* requireNotSelfGrant(actor, grant.userId, { from: grant.role, to: data.role });
  if (grant.role === data.role) {
    return { ok: true, updated: false };
  }

  const now = yield* nowSeconds;
  const auditId = yield* prefixedId('evt');
  const updated = yield* runUpdateDockerGrantBatch({
    grantId: data.grantId,
    auditId,
    now,
    actor,
    grant,
    role: data.role,
  });
  if (!updated) {
    const stillExists = yield* db('dockerRepositoryGrants.findAfterUpdate', (client) =>
      Sql.first(
        { id: dockerRepositoryGrants.fields.id },
        client`SELECT "docker_repository_grants"."id"
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."id" = ${data.grantId}`,
      ),
    );
    if (stillExists === undefined) {
      return yield* new DockerGrantError({
        reason: 'not_found',
        message: DOCKER_GRANT_NOT_FOUND_MESSAGE,
      });
    }

    return { ok: true, updated: false };
  }

  return { ok: true, updated: true };
});

/**
 * Revokes a grant. Missing grants are ignored.
 *
 * The grant is read first, then guarded by the manage check (administrators and owners of the
 * target) before anything is deleted.
 */
export const deleteDockerRepositoryGrantHandler = Effect.fn(
  'dockerGrants.deleteDockerRepositoryGrantHandler',
)(function* (input: unknown) {
  const data = yield* decodeInput(DeleteGrantSchema)(input);
  const actor = yield* (yield* CurrentUser).required;
  const grants = yield* DockerGrants;
  const grant = yield* db('dockerRepositoryGrants.findById', (client) =>
    Effect.map(
      selectGrants(client, sql`WHERE "docker_repository_grants"."id" = ${data.grantId}`),
      (result) => result[0],
    ),
  );
  if (grant === undefined) {
    return { ok: true, deleted: false };
  }

  yield* grants.assertCanManage(actor, targetOf(grant));
  const now = yield* nowSeconds;
  const auditId = yield* prefixedId('evt');
  const deleted = yield* runDeleteDockerGrantBatch({
    grantId: data.grantId,
    auditId,
    now,
    actor,
    grant,
  });
  return { ok: true, deleted };
});
