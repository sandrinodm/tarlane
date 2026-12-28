import type { GrantAuditRow } from '@/server/services/publish-grants.service.ts';
import type { PackageRole } from '@tarlane/db';

import { db } from '@/server/runtime/db.server.ts';
import { insertAuditRowWhere } from '@/server/services/audit-logs.service.ts';
import {
  buildGrantAuditRow,
  grantAuditStatement,
  PUBLISH_GRANT_ARCHIVED_MESSAGE,
  PublishGrantError,
  scopeOfPackageName,
} from '@/server/services/publish-grants.service.ts';
import { NPM_REVISION_GUARD_CONSTRAINT, publishGrants, users } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import { assertCanManageGrants } from './queries.server.ts';

/**
 * Upper bound on the cause chain searched for a tripped `npm_batch_guards` constraint.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Returns whether an error chain contains a tripped `npm_batch_guards` check constraint.
 */
export function isNpmBatchGuardViolation(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (current.message.includes(NPM_REVISION_GUARD_CONSTRAINT)) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

/**
 * SQL predicate that holds iff `actorId` currently has `users.role = 'admin'` or an active covering
 * `'owner'` grant in `npm_publish_grants` for `target`.
 */
function actorCanManagePublishTargetCondition(
  actorId: string,
  target: { readonly packageName: string | null; readonly organizationId: string | null },
): Sql.Fragment {
  if (target.packageName !== null) {
    const scope = scopeOfPackageName(target.packageName);
    const grantMatch =
      scope === null
        ? sql`"npm_publish_grants"."package_name" = ${target.packageName}`
        : Sql.or(
            sql`"npm_publish_grants"."package_name" = ${target.packageName}`,
            Sql.and(
              sql`"npm_organizations"."scope" = ${scope}`,
              sql`"npm_organizations"."status" = ${'active'}`,
            ),
          );
    return Sql.or(
      sql`EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${actorId} AND "users"."role" = ${'admin'})`,
      sql`EXISTS (
  SELECT 1
  FROM "npm_publish_grants"
  LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
  WHERE "npm_publish_grants"."user_id" = ${actorId}
    AND "npm_publish_grants"."role" = ${'owner'}
    AND ${grantMatch}
)`,
    );
  }

  return Sql.or(
    sql`EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${actorId} AND "users"."role" = ${'admin'})`,
    sql`EXISTS (
  SELECT 1
  FROM "npm_publish_grants"
  INNER JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
  WHERE "npm_publish_grants"."user_id" = ${actorId}
    AND "npm_publish_grants"."role" = ${'owner'}
    AND "npm_organizations"."id" = ${target.organizationId ?? ''}
    AND "npm_organizations"."status" = ${'active'}
)`,
  );
}

/**
 * SQL predicate that holds iff the target organization (or the organization owning a scoped
 * package) is archived or missing.
 */
function targetOrganizationUnavailableCondition(target: {
  readonly packageName: string | null;
  readonly organizationId: string | null;
}): Sql.Fragment | undefined {
  if (target.organizationId !== null) {
    return sql`NOT EXISTS (SELECT 1 FROM "npm_organizations" WHERE "npm_organizations"."id" = ${target.organizationId} AND "npm_organizations"."status" = ${'active'})`;
  }

  if (target.packageName !== null) {
    const scope = scopeOfPackageName(target.packageName);
    if (scope !== null) {
      return sql`EXISTS (SELECT 1 FROM "npm_organizations" WHERE "npm_organizations"."scope" = ${scope} AND "npm_organizations"."status" = ${'archived'})`;
    }
  }

  return undefined;
}

/**
 * Re-loads the actor's live role from D1 after an atomic batch guard aborts, so a demoted
 * administrator fails with the permission error instead of passing the cached session role.
 */
export const liveActorSubject = Effect.fnUntraced(function* (actorId: string) {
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
 * Executes the guarded batch that creates one publish grant and its audit log entry. Returns the
 * database error when the batch fails so the caller can distinguish guard aborts from races.
 */
export const runCreatePublishGrantBatch = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly eventId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly memberId: string;
  readonly target: { readonly packageName: string | null; readonly organizationId: string | null };
  readonly role: PackageRole;
  readonly grant: GrantAuditRow;
}) {
  const { id, eventId, now, actor, memberId, target, role, grant } = input;
  const database = yield* Database;
  const orgUnavailable = targetOrganizationUnavailableCondition(target);
  const guardViolated = Sql.or(
    sql`NOT (${actorCanManagePublishTargetCondition(actor.id, target)})`,
    sql`NOT EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ${memberId} AND "users"."role" = ${'member'})`,
    orgUnavailable,
  );
  return yield* database
    .query('publishGrants.createBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'publish_grant_precondition'}
WHERE ${guardViolated}`,
        client`INSERT INTO "npm_publish_grants" ${client.insert({
          id,
          userId: memberId,
          packageName: target.packageName,
          organizationId: target.organizationId,
          role,
          grantedByUserId: actor.id,
          createdAt: now,
        })}`,
        grantAuditStatement(client, {
          id: eventId,
          eventType: 'npm.publish_grant.create',
          actor: { userId: actor.id, label: actor.email },
          grant,
          now,
        }),
      ]),
    )
    .pipe(
      Effect.as(undefined),
      Effect.catchTag('DatabaseError', (error) => Effect.succeed(error)),
    );
});

/**
 * Executes the guarded batch that updates a publish grant role and writes its conditional audit log
 * entry. Returns whether the grant row was updated.
 */
export const runUpdatePublishGrantBatch = Effect.fnUntraced(function* (input: {
  readonly grantId: string;
  readonly eventId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly grant: GrantAuditRow;
  readonly role: PackageRole;
}) {
  const { grantId, eventId, now, actor, grant, role } = input;
  const orgUnavailable =
    role === 'owner' ? targetOrganizationUnavailableCondition(grant) : undefined;
  const guardViolated = Sql.or(
    sql`NOT (${actorCanManagePublishTargetCondition(actor.id, grant)})`,
    orgUnavailable,
  );
  const results = yield* (yield* Database)
    .query('publishGrants.updateBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'publish_grant_update_precondition'}
WHERE ${guardViolated}`,
        // Queued before the update so the audit row is written only when the expected row matches.
        insertAuditRowWhere(
          client,
          buildGrantAuditRow({
            id: eventId,
            eventType: 'npm.publish_grant.update',
            actor: { userId: actor.id, label: actor.email },
            grant: { ...grant, role },
            extraPayload: { previousRole: grant.role },
            now,
          }),
          sql`EXISTS (SELECT 1 FROM "npm_publish_grants" WHERE "npm_publish_grants"."id" = ${grantId} AND "npm_publish_grants"."role" = ${grant.role})`,
        ),
        Sql.rows(
          { id: publishGrants.fields.id },
          client`UPDATE "npm_publish_grants" SET "role" = ${role}
WHERE "npm_publish_grants"."id" = ${grantId} AND "npm_publish_grants"."role" = ${grant.role}
RETURNING "id"`,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isNpmBatchGuardViolation, () =>
        Effect.gen(function* () {
          const liveActor = yield* liveActorSubject(actor.id);
          yield* assertCanManageGrants(liveActor, grant);
          return yield* new PublishGrantError({
            reason: 'archived',
            message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
          });
        }),
      ),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const updated = results[2];
  return Array.isArray(updated) && updated.length > 0;
});

/**
 * Executes the guarded batch that deletes a publish grant and writes its conditional audit entry.
 * Returns whether a row was actually deleted.
 */
export const runDeletePublishGrantBatch = Effect.fnUntraced(function* (input: {
  readonly grantId: string;
  readonly eventId: string;
  readonly now: number;
  readonly actor: { readonly id: string; readonly email: string };
  readonly grant: GrantAuditRow;
}) {
  const { grantId, eventId, now, actor, grant } = input;
  const results = yield* (yield* Database)
    .query('publishGrants.deleteBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'publish_grant_delete_precondition'}
WHERE NOT (${actorCanManagePublishTargetCondition(actor.id, grant)})`,
        // Queued before the delete so no audit row is written if the grant was already removed.
        insertAuditRowWhere(
          client,
          buildGrantAuditRow({
            id: eventId,
            eventType: 'npm.publish_grant.delete',
            actor: { userId: actor.id, label: actor.email },
            grant,
            now,
          }),
          sql`EXISTS (SELECT 1 FROM "npm_publish_grants" WHERE "npm_publish_grants"."id" = ${grantId})`,
        ),
        Sql.rows(
          { id: publishGrants.fields.id },
          client`DELETE FROM "npm_publish_grants"
WHERE "npm_publish_grants"."id" = ${grantId}
RETURNING "id"`,
        ),
      ]),
    )
    .pipe(
      Effect.catchIf(isNpmBatchGuardViolation, () =>
        Effect.gen(function* () {
          const liveActor = yield* liveActorSubject(actor.id);
          yield* assertCanManageGrants(liveActor, grant);
          return yield* new PublishGrantError({
            reason: 'permission',
            message: 'Only administrators and owners can manage access.',
          });
        }),
      ),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  const deleted = results[2];
  return Array.isArray(deleted) && deleted.length > 0;
});
