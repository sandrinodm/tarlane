import type { DockerRepositoryRole } from '@tarlane/db';

import { db } from '@/server/runtime/db.server.ts';
import { insertAuditRowWhere } from '@/server/services/audit-logs.service.ts';
import {
  buildDockerGrantAuditRow,
  dockerGrantAuditPayload,
  DockerGrantError,
  dockerManageAccessMessage,
  namespaceOfDockerRepository,
} from '@/server/services/docker-repository-grants.service.ts';
import { DOCKER_MANIFEST_REFERENCES_CONSTRAINT, dockerRepositoryGrants, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import { targetOf } from './reads.server.ts';

/**
 * Upper bound on the cause chain searched for a tripped `docker_publication_guards` constraint.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Stored Docker grant shape needed by update and delete batch writes.
 */
type StoredDockerGrant = {
  /**
   * Stable grant identifier.
   */
  readonly id: string;

  /**
   * Member holding the grant.
   */
  readonly userId: string;

  /**
   * Member email recorded in audit logs.
   */
  readonly userEmail: string;

  /**
   * Repository covered by a repository grant; null for namespace grants.
   */
  readonly repositoryName: string | null;

  /**
   * Namespace covered by a namespace grant; null for repository grants.
   */
  readonly namespace: string | null;

  /**
   * Role currently stored on the grant.
   */
  readonly role: DockerRepositoryRole;
};

/**
 * Returns whether an error chain contains a tripped `docker_publication_guards` check constraint.
 */
export function isDockerGuardViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (current.message.includes(DOCKER_MANIFEST_REFERENCES_CONSTRAINT)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * SQL predicate that holds iff `actorId` currently has `users.role = 'admin'` or a covering
 * `'owner'` grant in `docker_repository_grants` for the target repository or namespace.
 */
function actorCanManageDockerTargetCondition(
  actorId: string,
  target: { readonly repositoryName: string | null; readonly namespace: string | null },
): Sql.Fragment {
  let grantMatch: Sql.Fragment;
  if (target.repositoryName !== null) {
    const ns = namespaceOfDockerRepository(target.repositoryName);
    grantMatch =
      ns === null
        ? sql`"docker_repository_grants"."repository_name" = ${target.repositoryName}`
        : Sql.or(
            sql`"docker_repository_grants"."repository_name" = ${target.repositoryName}`,
            sql`"docker_repository_grants"."namespace" = ${ns}`,
          );
  } else {
    grantMatch = sql`"docker_repository_grants"."namespace" = ${target.namespace ?? ''}`;
  }

  return Sql.or(
    sql`EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${actorId} AND "users"."role" = ${'admin'})`,
    sql`EXISTS (
  SELECT 1
  FROM "docker_repository_grants"
  WHERE "docker_repository_grants"."user_id" = ${actorId}
    AND "docker_repository_grants"."role" = ${'owner'}
    AND ${grantMatch}
)`,
  );
}

/**
 * Re-loads the actor's live role from D1 after an atomic batch guard aborts.
 */
export const liveDockerActor = Effect.fnUntraced(function* (actorId: string) {
  const row = yield* db('users.findActorRole', (client) =>
    Sql.first(
      { id: users.fields.id, role: users.fields.role },
      client`SELECT "users"."id", "users"."role"
FROM "users"
WHERE "users"."id" = ${actorId}`,
    ),
  );
  return { id: actorId, role: row?.role ?? ('member' as const) };
});

/**
 * Executes the guarded batch that creates one Docker grant and its audit entry.
 */
export const runCreateDockerGrantBatch = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly auditId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly member: { readonly id: string; readonly email: string };
  readonly repositoryName: string | null;
  readonly namespace: string | null;
  readonly role: DockerRepositoryRole;
}) {
  const { id, auditId, now, actor, member, repositoryName, namespace, role } = input;
  const guardViolated = Sql.or(
    sql`NOT (${actorCanManageDockerTargetCondition(actor.id, { repositoryName, namespace })})`,
    sql`NOT EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${member.id} AND "users"."role" = ${'member'})`,
  );
  return yield* (yield* Database).query('dockerRepositoryGrants.createBatch', (client) =>
    Sql.batch(client, [
      client`INSERT INTO "docker_publication_guards" ("reference")
SELECT ${'docker_grant_create_precondition'}
WHERE ${guardViolated}`,
      client`INSERT INTO "docker_repository_grants" ${client.insert({
        id,
        userId: member.id,
        repositoryName,
        namespace,
        role,
        grantedByUserId: actor.id,
        createdAt: now,
      })}`,
      client`INSERT INTO "audit_logs" ${client.insert(
        buildDockerGrantAuditRow({
          id: auditId,
          eventType: 'docker.repository_grant.create',
          actor: { userId: actor.id, label: actor.email },
          repositoryName,
          namespace,
          payload: dockerGrantAuditPayload({
            grantId: id,
            member,
            repositoryName,
            namespace,
            role,
          }),
          now,
        }),
      )}`,
    ]),
  );
});

/**
 * Executes the guarded batch that updates a Docker grant role and writes a conditional audit entry.
 * Returns whether the grant row was updated.
 */
export const runUpdateDockerGrantBatch = Effect.fnUntraced(function* (input: {
  readonly grantId: string;
  readonly auditId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly grant: StoredDockerGrant;
  readonly role: DockerRepositoryRole;
}) {
  const { grantId, auditId, now, actor, grant, role } = input;
  const results = yield* (yield* Database)
    .query('dockerRepositoryGrants.updateRoleBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "docker_publication_guards" ("reference")
SELECT ${'docker_grant_update_precondition'}
WHERE NOT (${actorCanManageDockerTargetCondition(actor.id, grant)})`,
        // Queued before the update so no audit row is written when zero rows match the prior role.
        insertAuditRowWhere(
          client,
          buildDockerGrantAuditRow({
            id: auditId,
            eventType: 'docker.repository_grant.update',
            actor: { userId: actor.id, label: actor.email },
            repositoryName: grant.repositoryName,
            namespace: grant.namespace,
            payload: {
              ...dockerGrantAuditPayload({
                grantId: grant.id,
                member: { id: grant.userId, email: grant.userEmail },
                repositoryName: grant.repositoryName,
                namespace: grant.namespace,
                role,
              }),
              previousRole: grant.role,
            },
            now,
          }),
          sql`EXISTS (SELECT 1 FROM "docker_repository_grants" WHERE "docker_repository_grants"."id" = ${grantId} AND "docker_repository_grants"."role" = ${grant.role})`,
        ),
        Sql.rows(
          { id: dockerRepositoryGrants.fields.id },
          client`UPDATE "docker_repository_grants" SET "role" = ${role}
WHERE "docker_repository_grants"."id" = ${grantId} AND "docker_repository_grants"."role" = ${grant.role}
RETURNING "id"`,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isDockerGuardViolation, () =>
        Effect.fail(
          new DockerGrantError({
            reason: 'access_required',
            message: dockerManageAccessMessage(targetOf(grant)),
          }),
        ),
      ),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const updated = results[2];
  return Array.isArray(updated) && updated.length > 0;
});

/**
 * Executes the guarded batch that deletes a Docker grant and writes a conditional audit entry.
 * Returns whether a row was deleted.
 */
export const runDeleteDockerGrantBatch = Effect.fnUntraced(function* (input: {
  readonly grantId: string;
  readonly auditId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly grant: StoredDockerGrant;
}) {
  const { grantId, auditId, now, actor, grant } = input;
  const results = yield* (yield* Database)
    .query('dockerRepositoryGrants.deleteBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "docker_publication_guards" ("reference")
SELECT ${'docker_grant_delete_precondition'}
WHERE NOT (${actorCanManageDockerTargetCondition(actor.id, grant)})`,
        // Queued before the delete so no audit row is written if the grant was already deleted.
        insertAuditRowWhere(
          client,
          buildDockerGrantAuditRow({
            id: auditId,
            eventType: 'docker.repository_grant.delete',
            actor: { userId: actor.id, label: actor.email },
            repositoryName: grant.repositoryName,
            namespace: grant.namespace,
            payload: dockerGrantAuditPayload({
              grantId: grant.id,
              member: { id: grant.userId, email: grant.userEmail },
              repositoryName: grant.repositoryName,
              namespace: grant.namespace,
              role: grant.role,
            }),
            now,
          }),
          sql`EXISTS (SELECT 1 FROM "docker_repository_grants" WHERE "docker_repository_grants"."id" = ${grantId})`,
        ),
        Sql.rows(
          { id: dockerRepositoryGrants.fields.id },
          client`DELETE FROM "docker_repository_grants"
WHERE "docker_repository_grants"."id" = ${grantId}
RETURNING "id"`,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isDockerGuardViolation, () =>
        Effect.fail(
          new DockerGrantError({
            reason: 'access_required',
            message: dockerManageAccessMessage(targetOf(grant)),
          }),
        ),
      ),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const deleted = results[2];
  return Array.isArray(deleted) && deleted.length > 0;
});
