import type { auditLogs, DockerRepositoryRole, Insert } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { QueryError } from '@tarlane/db/sql';

import { Ids } from '@tarlane/crypto';
import { dockerRepositoryGrants, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Context, Effect, Layer } from 'effect';

import type {
  DockerGrantAccess,
  DockerGrantDeletionAuditOptions,
  DockerGrantTarget,
  DockerViewer,
  DockerViewerRole,
} from './docker-repository-grants.helpers.ts';

import { prefixedId } from '../ids.server.ts';
import { nowSeconds } from '../utils.server.ts';
import {
  buildDockerGrantAuditRow,
  canManageDockerGrantTarget,
  DOCKER_CREDENTIAL_ACCESS_MESSAGE,
  DOCKER_MAINTAINER_ACCESS_MESSAGE,
  dockerGrantAuditPayload,
  DockerGrantError,
  dockerManageAccessMessage,
  isDockerTargetCovered,
  namespaceOfDockerRepository,
  strongestDockerRole,
} from './docker-repository-grants.helpers.ts';

export {
  buildDockerGrantAuditRow,
  canManageDockerGrantTarget,
  DOCKER_CREDENTIAL_ACCESS_MESSAGE,
  DOCKER_CREDENTIAL_TARGET_MESSAGE,
  DOCKER_GRANT_INVALID_MEMBER_MESSAGE,
  DOCKER_GRANT_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_REPOSITORY_NOT_FOUND_MESSAGE,
  DOCKER_GRANT_USER_NOT_FOUND_MESSAGE,
  DOCKER_MAINTAINER_ACCESS_MESSAGE,
  DOCKER_NAMESPACE_PATTERN,
  DOCKER_SELF_GRANT_MESSAGE,
  dockerGrantAuditPayload,
  dockerGrantConflictMessage,
  DockerGrantError,
  dockerManageAccessMessage,
  namespaceOfDockerRepository,
  normalizeDockerCredentialTarget,
  repositoryRoleFromAccess,
  requireNotSelfGrant,
} from './docker-repository-grants.helpers.ts';
export type {
  DockerGrantAccess,
  DockerGrantDeletionAuditOptions,
  DockerGrantTarget,
  DockerViewer,
  DockerViewerRole,
} from './docker-repository-grants.helpers.ts';

/**
 * Audit rows inserted per statement. Each row binds 16 parameters and D1 allows 100 per statement.
 */
const AUDIT_INSERT_CHUNK = 5;

/**
 * Query runner that converts database errors into defects.
 */
type DockerGrantQuery = <A>(
  operation: string,
  run: (db: DatabaseClient) => Effect.Effect<A, QueryError>,
) => Effect.Effect<A>;

/**
 * Builds the deletion-audit row loader for {@link DockerGrants}.
 */
function makeDockerDeletionAuditLoader(query: DockerGrantQuery, ids: Ids['Service']) {
  return Effect.fn('DockerGrants.deletionAuditRows')(function* (
    userId: string,
    options: DockerGrantDeletionAuditOptions,
  ) {
    const rows = yield* query('dockerRepositoryGrants.listForDeletionAudit', (db) =>
      Sql.rows(
        {
          id: dockerRepositoryGrants.fields.id,
          repositoryName: dockerRepositoryGrants.fields.repositoryName,
          namespace: dockerRepositoryGrants.fields.namespace,
          role: dockerRepositoryGrants.fields.role,
          userEmail: users.fields.email,
        },
        db`SELECT "docker_repository_grants"."id",
  "docker_repository_grants"."repository_name" AS "repositoryName",
  "docker_repository_grants"."namespace",
  "docker_repository_grants"."role",
  "users"."email" AS "userEmail"
FROM "docker_repository_grants"
INNER JOIN "users" ON "users"."id" = "docker_repository_grants"."user_id"
WHERE "docker_repository_grants"."user_id" = ${userId}`,
      ),
    );
    if (rows.length === 0) {
      return [];
    }

    const now = options.now ?? (yield* nowSeconds);
    const actor = options.actor ?? { userId: null, label: 'system' };
    // Sequential: ids are drawn in row order.
    return yield* Effect.forEach(
      rows,
      (row) =>
        Effect.map(prefixedId('evt').pipe(Effect.provideService(Ids, ids)), (id) =>
          buildDockerGrantAuditRow({
            id,
            eventType: 'docker.repository_grant.delete',
            actor,
            repositoryName: row.repositoryName,
            namespace: row.namespace,
            payload: {
              ...dockerGrantAuditPayload({
                grantId: row.id,
                member: { id: userId, email: row.userEmail },
                repositoryName: row.repositoryName,
                namespace: row.namespace,
                role: row.role,
              }),
              reason: 'user_deleted',
            },
            now,
          }),
        ),
      { concurrency: 1 },
    );
  });
}

/**
 * Builds the read operations for {@link DockerGrants}.
 */
function makeDockerGrantQueries(query: DockerGrantQuery) {
  const loadAccess = Effect.fn('DockerGrants.loadAccess')(function* (userId: string) {
    const rows = yield* query('dockerRepositoryGrants.listForUser', (db) =>
      Sql.rows(
        {
          repositoryName: dockerRepositoryGrants.fields.repositoryName,
          namespace: dockerRepositoryGrants.fields.namespace,
          role: dockerRepositoryGrants.fields.role,
        },
        db`SELECT "docker_repository_grants"."repository_name" AS "repositoryName", "docker_repository_grants"."namespace", "docker_repository_grants"."role"
FROM "docker_repository_grants"
WHERE "docker_repository_grants"."user_id" = ${userId}`,
      ),
    );
    const repositories = new Map<string, DockerRepositoryRole>();
    const namespaces = new Map<string, DockerRepositoryRole>();
    for (const row of rows) {
      if (row.repositoryName !== null) {
        repositories.set(row.repositoryName, row.role);
      } else if (row.namespace !== null) {
        namespaces.set(row.namespace, row.role);
      }
    }

    return { repositories, namespaces } satisfies DockerGrantAccess;
  });

  const viewerRole = Effect.fn('DockerGrants.viewerRole')(function* (
    viewer: DockerViewer,
    repositoryName: string,
  ) {
    if (viewer.role === 'admin') {
      return 'admin' as const;
    }

    const namespace = namespaceOfDockerRepository(repositoryName);
    const rows = yield* query('dockerRepositoryGrants.listForViewer', (db) =>
      Sql.rows(
        { role: dockerRepositoryGrants.fields.role },
        db`SELECT "docker_repository_grants"."role"
FROM "docker_repository_grants"
WHERE ${Sql.and(
          sql`"docker_repository_grants"."user_id" = ${viewer.id}`,
          namespace === null
            ? sql`"docker_repository_grants"."repository_name" = ${repositoryName}`
            : Sql.or(
                sql`"docker_repository_grants"."repository_name" = ${repositoryName}`,
                sql`"docker_repository_grants"."namespace" = ${namespace}`,
              ),
        )}`,
      ),
    );
    return rows.reduce<DockerRepositoryRole | null>(
      (role, row) => strongestDockerRole(role, row.role),
      null,
    );
  });

  return { loadAccess, viewerRole };
}

/**
 * Docker repository grants: what a user may do on a repository or namespace. A failed query is a
 * defect, so callers see the driver error as they did before.
 */
export class DockerGrants extends Context.Service<
  DockerGrants,
  {
    /**
     * Loads every grant a user holds.
     */
    readonly loadAccess: (userId: string) => Effect.Effect<DockerGrantAccess>;

    /**
     * Returns the viewer's effective role on one repository.
     */
    readonly viewerRole: (
      viewer: DockerViewer,
      repositoryName: string,
    ) => Effect.Effect<DockerViewerRole>;

    /**
     * Fails unless the viewer is an administrator or holds any grant covering the repository.
     */
    readonly assertCanPushOrDelete: (
      viewer: DockerViewer,
      repositoryName: string,
    ) => Effect.Effect<void, DockerGrantError>;

    /**
     * Fails unless the viewer may manage who has access to the target.
     */
    readonly assertCanManage: (
      viewer: DockerViewer,
      target: DockerGrantTarget,
    ) => Effect.Effect<void, DockerGrantError>;

    /**
     * Fails unless a member's grants allow a push or delete credential for the target. Callers
     * handle administrators before this check.
     */
    readonly assertMemberCanUseTarget: (
      userId: string,
      target: string,
    ) => Effect.Effect<void, DockerGrantError>;

    /**
     * Builds one `docker.repository_grant.delete` audit row for every Docker grant a user holds.
     * User deletion cascades the grants away, so it loads these rows first to keep a trail of the
     * lost access.
     */
    readonly loadDeletionAuditRows: (
      userId: string,
      options?: DockerGrantDeletionAuditOptions,
    ) => Effect.Effect<Array<Insert<typeof auditLogs>>>;

    /**
     * Writes one `docker.repository_grant.delete` audit row for every Docker grant a user holds,
     * and returns the number of rows written.
     */
    readonly auditForUserDeletion: (
      userId: string,
      options?: DockerGrantDeletionAuditOptions,
    ) => Effect.Effect<number>;
  }
>()('@tarlane/web/DockerGrants') {
  /**
   * Docker grants over the dashboard database.
   */
  static readonly layer: Layer.Layer<DockerGrants, never, Database | Ids> = Layer.effect(
    DockerGrants,
    Effect.gen(function* () {
      const database = yield* Database;
      const ids = yield* Ids;
      /**
       * Runs one query; a failure is a defect.
       */
      const query: DockerGrantQuery = (operation, run) =>
        database.query(operation, run).pipe(Effect.orDie);
      const { loadAccess, viewerRole } = makeDockerGrantQueries(query);
      const deletionAuditRows = makeDockerDeletionAuditLoader(query, ids);
      return DockerGrants.of({
        loadAccess,
        viewerRole,
        assertCanPushOrDelete: Effect.fn('DockerGrants.assertCanPushOrDelete')(
          function* (viewer, repositoryName) {
            if ((yield* viewerRole(viewer, repositoryName)) === null) {
              return yield* new DockerGrantError({
                reason: 'access_required',
                message: DOCKER_MAINTAINER_ACCESS_MESSAGE,
              });
            }

            return undefined;
          },
        ),
        assertCanManage: Effect.fn('DockerGrants.assertCanManage')(function* (viewer, target) {
          if (viewer.role === 'admin') {
            return undefined;
          }

          const access = yield* loadAccess(viewer.id);
          if (!canManageDockerGrantTarget(viewer, access, target)) {
            return yield* new DockerGrantError({
              reason: 'access_required',
              message: dockerManageAccessMessage(target),
            });
          }

          return undefined;
        }),
        assertMemberCanUseTarget: Effect.fn('DockerGrants.assertMemberCanUseTarget')(
          function* (userId, target) {
            const access = yield* loadAccess(userId);
            if (!isDockerTargetCovered(access, target)) {
              return yield* new DockerGrantError({
                reason: 'access_required',
                message: DOCKER_CREDENTIAL_ACCESS_MESSAGE,
              });
            }

            return undefined;
          },
        ),
        loadDeletionAuditRows: (userId, options = {}) => deletionAuditRows(userId, options),
        auditForUserDeletion: Effect.fn('DockerGrants.auditForUserDeletion')(function* (
          userId,
          options = {},
        ) {
          const events = yield* deletionAuditRows(userId, options);
          // D1 caps bound parameters per statement, so write the rows in small chunks.
          for (const chunk of Sql.chunk(events, AUDIT_INSERT_CHUNK)) {
            yield* query(
              'auditLogs.insertGrantDeletions',
              (db) => db`INSERT INTO "audit_logs" ${db.insert(Sql.nonEmpty(chunk))}`,
            );
          }

          return events.length;
        }),
      });
    }),
  );
}
