import type {
  WorkloadGrantActions,
  WorkloadGrantAuditRow,
} from '@/server/services/workloads.service.ts';
import type { WorkloadPermission, WorkloadProvider } from '@tarlane/db';

import { db } from '@/server/runtime/db.server.ts';
import { PUBLISH_GRANT_ARCHIVED_MESSAGE } from '@/server/services/publish-grants.service.ts';
import {
  genericWorkloadFailure,
  grantActionColumns,
  invalidWorkloadInput,
  revokeWorkloadSessionsStatement,
  WorkloadError,
  workloadGrantAuditStatement,
  workloadGrantUpdateAuditStatement,
} from '@/server/services/workloads.service.ts';
import {
  grantCapacityExceeded,
  isWorkloadGuardViolation,
  npmWorkloadGrants,
  workloadGrantMissing,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import type { CreateWorkloadGrantResult } from './model.ts';
import type { ResolvedTarget } from './queries.server.ts';

import {
  actorCanManageWorkloadTargetCondition,
  assertCanAddGrant,
  existingGrantOutcome,
  findExistingGrant,
  findGrantWorkload,
  grantLimitReached,
  grantNotFound,
  isNpmBatchGuardViolation,
  liveWorkloadActor,
  targetOrganizationUnavailableCondition,
} from './guards.server.ts';
import {
  assertCanManageTarget,
  assertPublishGrantCapacity,
  MAX_GRANTS_PER_WORKLOAD,
  MAX_PUBLISH_GRANTS_PER_PACKAGE,
  resolveTarget,
} from './queries.server.ts';

/**
 * Everything `insertGrant` writes for a new grant.
 */
export type InsertGrantInput = {
  /**
   * Identifier of the new grant.
   */
  readonly id: string;

  /**
   * Identifier of the audit event that records the grant.
   */
  readonly eventId: string;

  /**
   * Unix timestamp of the write, in seconds.
   */
  readonly now: number;

  /**
   * Administrator or owner who creates the grant.
   */
  readonly actor: { readonly id: string; readonly email: string };

  /**
   * Workload that receives the grant.
   */
  readonly workload: {
    /**
     * Workload identifier.
     */
    readonly id: string;

    /**
     * Display name of the workload.
     */
    readonly name: string;

    /**
     * OIDC provider of the workload.
     */
    readonly provider: WorkloadProvider;
  };

  /**
   * Package or organization the grant covers.
   */
  readonly target: ResolvedTarget;

  /**
   * Permission the grant gives.
   */
  readonly permission: WorkloadPermission;

  /**
   * Npm actions the grant stores.
   */
  readonly actions: WorkloadGrantActions;

  /**
   * Audit row describing the grant.
   */
  readonly grant: WorkloadGrantAuditRow;
};

/**
 * Everything `writeGrantUpdate` needs to change an existing grant.
 */
export type GrantUpdateWrite = {
  /**
   * Grant row as it is stored before the update.
   */
  readonly current: {
    /**
     * Identifier of the grant.
     */
    readonly id: string;

    /**
     * Workload that holds the grant.
     */
    readonly workloadId: string;

    /**
     * Package the grant covers; null for organization grants.
     */
    readonly packageName: string | null;

    /**
     * Organization the grant covers; null for package grants.
     */
    readonly organizationId: string | null;

    /**
     * Npm scope of the covered organization; null for package grants.
     */
    readonly organizationScope: string | null;
  };

  /**
   * Audit row of the grant before the update, for the audit event.
   */
  readonly previous: WorkloadGrantAuditRow;

  /**
   * Permission after the update.
   */
  readonly permission: WorkloadPermission;

  /**
   * Npm actions after the update.
   */
  readonly actions: WorkloadGrantActions;

  /**
   * Administrator or owner who changes the grant.
   */
  readonly actor: { readonly id: string; readonly email: string };

  /**
   * Identifier of the audit event that records the change.
   */
  readonly eventId: string;

  /**
   * Unix timestamp of the write, in seconds.
   */
  readonly now: number;
};

/**
 * Writes a new grant and its audit event in one batch. When the batch is refused, the failure is
 * explained: a precondition change, a limit that a concurrent request reached first, or the grant
 * that such a request created in the meantime.
 */
export const insertGrant = Effect.fnUntraced(function* (input: InsertGrantInput) {
  const { id, eventId, now, actor, workload, target, permission, actions, grant } = input;
  const database = yield* Database;
  const orgUnavailable = targetOrganizationUnavailableCondition(target);
  const preconditionViolated = Sql.or(
    sql`NOT (${actorCanManageWorkloadTargetCondition(actor.id, target)})`,
    sql`NOT EXISTS (SELECT 1 FROM "workloads" WHERE "workloads"."id" = ${workload.id} AND "workloads"."enabled" = ${1})`,
    orgUnavailable,
  );
  const failure = yield* database
    .query('workloadGrants.createBatch', (client) =>
      Sql.batch(client, [
        // Aborts the batch when actor authority, workload enabled state, or organization status
        // changed concurrently.
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'workload_grant_create_precondition'}
WHERE ${preconditionViolated}`,
        // Aborts the batch when a concurrent request took the last slot.
        client`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${Sql.and(
          sql`"workloads"."id" = ${workload.id}`,
          grantCapacityExceeded({
            workloadId: workload.id,
            publishPackageName:
              target.packageName !== null && permission === 'publish' ? target.packageName : null,
            maxPerWorkload: MAX_GRANTS_PER_WORKLOAD,
            maxPublishPerPackage: MAX_PUBLISH_GRANTS_PER_PACKAGE,
          }),
        )}`,
        client`INSERT INTO "npm_workload_grants" ${client.insert({
          id,
          workloadId: workload.id,
          packageName: target.packageName,
          organizationId: target.organizationId,
          permission,
          ...grantActionColumns(permission, actions),
          grantedByUserId: actor.id,
          grantedByTokenId: null,
          createdAt: now,
          updatedAt: now,
        })}`,
        workloadGrantAuditStatement(client, {
          id: eventId,
          eventType: 'npm.workload_grant.create',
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
  if (failure !== undefined) {
    if (isNpmBatchGuardViolation(failure)) {
      const refreshedTarget = yield* resolveTarget({
        packageName: target.packageName,
        organizationId: target.organizationId,
      });
      const liveActor = yield* liveWorkloadActor(actor.id);
      yield* assertCanManageTarget(liveActor, refreshedTarget);
      const refreshedWorkload = yield* findGrantWorkload(workload.id);
      yield* assertCanAddGrant(refreshedWorkload, refreshedTarget, permission);
    }

    if (isWorkloadGuardViolation(failure)) {
      if (target.packageName !== null && permission === 'publish') {
        yield* assertPublishGrantCapacity(target.packageName);
      }

      return yield* grantLimitReached();
    }

    // A concurrent request may have inserted the same grant between the check and the insert.
    const raced = yield* findExistingGrant(workload.id, target);
    if (raced === undefined) {
      return yield* genericWorkloadFailure(
        'workload.grant.create_failed',
        'Could not grant access. Try again in a moment.',
        failure.cause,
      );
    }

    return yield* existingGrantOutcome(raced, permission, actions);
  }

  return { id, created: true } satisfies CreateWorkloadGrantResult;
});

/**
 * Matches a stored grant that the update would change.
 */
function grantDiffersCondition(write: GrantUpdateWrite): Sql.Fragment {
  const next = grantActionColumns(write.permission, write.actions);
  return sql`EXISTS (SELECT 1 FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${write.current.id}
  AND NOT ("npm_workload_grants"."permission" = ${write.permission}
    AND "npm_workload_grants"."allow_publish" = ${next.allowPublish}
    AND "npm_workload_grants"."allow_stage" = ${next.allowStage}
    AND "npm_workload_grants"."allow_dist_tag" = ${next.allowDistTag}))`;
}

/**
 * Matches a stored grant that the update would give publish access or an action it does not have.
 * It reads the row when the batch runs, because another edit may have narrowed the grant since.
 */
function grantWidensCondition(write: GrantUpdateWrite): Sql.Fragment | undefined {
  if (write.permission !== 'publish') {
    return undefined;
  }

  const next = grantActionColumns(write.permission, write.actions);
  return sql`EXISTS (SELECT 1 FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${write.current.id}
  AND ("npm_workload_grants"."permission" = ${'read'}
    OR "npm_workload_grants"."allow_publish" < ${next.allowPublish}
    OR "npm_workload_grants"."allow_stage" < ${next.allowStage}
    OR "npm_workload_grants"."allow_dist_tag" < ${next.allowDistTag}))`;
}

/**
 * Explains why a `writeGrantUpdate` precondition guard aborted: missing grant, lost authority,
 * disabled workload, or archived organization.
 */
const explainUpdatePreconditionFailure = Effect.fnUntraced(function* (write: GrantUpdateWrite) {
  const { current, actor } = write;
  const found = yield* db('workloadGrants.find', (client) =>
    Sql.first(
      { id: npmWorkloadGrants.fields.id },
      client`SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${current.id}`,
    ),
  );
  if (found === undefined) {
    return yield* grantNotFound();
  }

  const liveActor = yield* liveWorkloadActor(actor.id);
  yield* assertCanManageTarget(liveActor, current);
  const refreshedWorkload = yield* findGrantWorkload(current.workloadId);
  if (refreshedWorkload.enabled !== 1) {
    return yield* invalidWorkloadInput("Disabled workloads can't receive new access grants.");
  }

  return yield* new WorkloadError({
    reason: 'archived',
    message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
  });
});

/**
 * Explains why a `writeGrantUpdate` workload guard aborted: missing grant or package publish limit.
 */
const explainUpdateWorkloadGuardFailure = Effect.fnUntraced(function* (
  current: GrantUpdateWrite['current'],
) {
  const found = yield* db('workloadGrants.find', (client) =>
    Sql.first(
      { id: npmWorkloadGrants.fields.id },
      client`SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${current.id}`,
    ),
  );
  if (found === undefined) {
    return yield* grantNotFound();
  }

  // Otherwise the package's publish limit tripped; the check names it.
  if (current.packageName !== null) {
    yield* assertPublishGrantCapacity(current.packageName);
  }

  return yield* new WorkloadError({
    reason: 'limit',
    message:
      `A package can have at most ${MAX_PUBLISH_GRANTS_PER_PACKAGE} workloads with ` +
      'publish access, including disabled workloads.',
  });
});

/**
 * Runs the batch that changes an existing grant, and returns the grant rows it updated. An empty
 * result means the grant was deleted in the meantime.
 */
export const writeGrantUpdate = Effect.fnUntraced(function* (write: GrantUpdateWrite) {
  const { current, previous, permission, actions, actor, eventId, now } = write;
  const targetsPublish = current.packageName !== null && permission === 'publish';
  const differs = grantDiffersCondition(write);
  const widens = grantWidensCondition(write);
  // Publish access is only added to an enabled workload and outside archived organizations.
  const cannotWiden = Sql.or(
    sql`NOT EXISTS (SELECT 1 FROM "workloads" WHERE "workloads"."id" = ${current.workloadId} AND "workloads"."enabled" = ${1})`,
    targetOrganizationUnavailableCondition(current),
  );
  const preconditionViolated = Sql.or(
    sql`NOT (${actorCanManageWorkloadTargetCondition(actor.id, current)})`,
    widens === undefined ? undefined : Sql.and(widens, cannotWiden),
  );
  const results = yield* (yield* Database)
    .query('workloadGrants.updateBatch', (client) =>
      Sql.batch(client, [
        client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'workload_grant_update_precondition'}
WHERE ${preconditionViolated}`,
        // Aborts the batch when a concurrent request filled the package's publish slots.
        client`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${Sql.and(
          sql`"workloads"."id" = ${current.workloadId}`,
          sql`NOT EXISTS (SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."id" = ${current.id}) AND ("npm_workload_grants"."permission" = ${'publish'})))`,
          grantCapacityExceeded({
            workloadId: null,
            publishPackageName: targetsPublish ? current.packageName : null,
            maxPerWorkload: MAX_GRANTS_PER_WORKLOAD,
            maxPublishPerPackage: MAX_PUBLISH_GRANTS_PER_PACKAGE,
          }),
        )}`,
        // Queued before the update so `previous` is read from the row it replaces. An edit that a
        // concurrent request already made records nothing and leaves the sessions alone.
        workloadGrantUpdateAuditStatement(client, {
          id: eventId,
          actor: { userId: actor.id, label: actor.email },
          grant: { ...previous, permission, actions },
          onlyWhere: differs,
          now,
        }),
        revokeWorkloadSessionsStatement(client, current.workloadId, now, differs),
        Sql.rows(
          { id: npmWorkloadGrants.fields.id },
          client`UPDATE "npm_workload_grants" SET ${Sql.assignments({
            permission,
            ...grantActionColumns(permission, actions),
            updatedAt: now,
          })}
WHERE "npm_workload_grants"."id" = ${current.id}
RETURNING "id"`,
        ),
        // Aborts the batch when the grant was deleted after it was read.
        client`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${workloadGrantMissing(current.id)}`,
      ]),
    )
    .pipe(
      Effect.catchIf(isNpmBatchGuardViolation, () => explainUpdatePreconditionFailure(write)),
      Effect.catchIf(isWorkloadGuardViolation, () => explainUpdateWorkloadGuardFailure(current)),
      Effect.catchTag('DatabaseError', Effect.die),
    );
  return results[4];
});
