import type {
  WorkloadGrantActions,
  WorkloadGrantAuditRow,
} from '@/server/services/workloads.service.ts';
import type { WorkloadPermission } from '@tarlane/db';

import { prefixedId } from '@/server/ids.server.ts';
import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { PUBLISH_GRANT_ARCHIVED_MESSAGE } from '@/server/services/publish-grants.service.ts';
import {
  invalidWorkloadInput,
  parseWorkloadInput,
  revokeWorkloadSessionsStatement,
  selectWorkloadGrantRows,
  toWorkloadGrantAuditRow,
  WorkloadError,
  workloadGrantDeleteAuditStatement,
} from '@/server/services/workloads.service.ts';
import { nowSeconds } from '@/server/utils.server.ts';
import { npmWorkloadGrants } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect } from 'effect';

import {
  actorCanManageWorkloadTargetCondition,
  assertCanAddGrant,
  assertGrantTargetExists,
  existingGrantOutcome,
  findExistingGrant,
  findGrantWorkload,
  grantNotFound,
  isNpmBatchGuardViolation,
  liveWorkloadActor,
} from './guards.server.ts';
import {
  assertCanManageTarget,
  assertPublishGrantCapacity,
  CreateGrantSchema,
  DeleteGrantSchema,
  resolveActions,
  resolveTarget,
  sameActions,
  UpdateGrantSchema,
} from './queries.server.ts';
import {
  getOrganizationWorkloadGrantsHandler,
  getPackageWorkloadGrantsHandler,
  getWorkloadGrantCandidatesHandler,
  getWorkloadGrantsHandler,
  getWorkloadGrantTargetsHandler,
} from './reads.server.ts';
import { insertGrant, writeGrantUpdate } from './writes.server.ts';

export {
  getOrganizationWorkloadGrantsHandler,
  getPackageWorkloadGrantsHandler,
  getWorkloadGrantCandidatesHandler,
  getWorkloadGrantsHandler,
  getWorkloadGrantTargetsHandler,
};

/**
 * Grants an existing, enabled workload read or publish access to a package or organization.
 *
 * Administrators, owners of the package, and owners of the organization (for organization grants
 * and its packages) can do this. Vercel workloads only receive read access. Live tokens stay valid:
 * a new grant only widens what the next exchange returns, like `npm trust create`.
 *
 * Order: input, signed-in user, target lookup and management check, then the package, organization
 * and workload lookups, and only then the write.
 */
export const createWorkloadGrantHandler = Effect.fn('workloadGrants.createWorkloadGrantHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(CreateGrantSchema)(input);
    const actor = yield* (yield* CurrentUser).required;
    const target = yield* resolveTarget(data);
    yield* assertCanManageTarget(actor, target);
    yield* assertGrantTargetExists(target);
    const workload = yield* findGrantWorkload(data.workloadId);
    const actions = yield* resolveActions(workload.provider, data.permission, data.actions);
    const existing = yield* findExistingGrant(workload.id, target);
    if (existing !== undefined) {
      return yield* existingGrantOutcome(existing, data.permission, actions);
    }

    yield* assertCanAddGrant(workload, target, data.permission);
    const id = yield* prefixedId('wg');
    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    const grant: WorkloadGrantAuditRow = {
      id,
      workloadId: workload.id,
      workloadName: workload.name,
      provider: workload.provider,
      packageName: target.packageName,
      organizationId: target.organizationId,
      organizationScope: target.organizationScope,
      permission: data.permission,
      actions,
    };
    return yield* insertGrant({
      id,
      eventId,
      now,
      actor,
      workload,
      target,
      permission: data.permission,
      actions,
      grant,
    });
  },
);

/**
 * Returns whether an update grants or widens publish permissions or actions.
 */
function isWideningPublishUpdate(
  previous: WorkloadGrantAuditRow,
  permission: WorkloadPermission,
  actions: WorkloadGrantActions,
): boolean {
  if (previous.permission === 'read' && permission === 'publish') {
    return true;
  }

  return (
    permission === 'publish' &&
    ((actions.allowPublish && !previous.actions.allowPublish) ||
      (actions.allowStage && !previous.actions.allowStage) ||
      (actions.allowDistTag && !previous.actions.allowDistTag))
  );
}

/**
 * Fails when a publish-widening update targets a disabled workload or an archived organization.
 */
const assertCanWidenGrant = Effect.fnUntraced(function* (row: {
  readonly workloadEnabled: number;
  readonly organizationStatus: string | null;
  readonly packageName: string | null;
  readonly organizationId: string | null;
}) {
  if (row.workloadEnabled !== 1) {
    return yield* invalidWorkloadInput("Disabled workloads can't receive new access grants.");
  }

  const resolvedGrantTarget = yield* resolveTarget({
    packageName: row.packageName,
    organizationId: row.organizationId,
  });
  if (row.organizationStatus === 'archived' || resolvedGrantTarget.organizationArchived) {
    return yield* new WorkloadError({
      reason: 'archived',
      message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
    });
  }

  return undefined;
});

/**
 * Changes the permission or npm actions of a workload grant; same permission rule as creating it.
 *
 * The workload's live tokens are revoked when anything changes.
 */
export const updateWorkloadGrantHandler = Effect.fn('workloadGrants.updateWorkloadGrantHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(UpdateGrantSchema)(input);
    const actor = yield* (yield* CurrentUser).required;
    const row = yield* db('workloadGrants.find', (client) =>
      Effect.map(
        selectWorkloadGrantRows(client, sql`WHERE "npm_workload_grants"."id" = ${data.grantId}`),
        (result) => result[0],
      ),
    );
    if (row === undefined) {
      return yield* grantNotFound();
    }

    yield* assertCanManageTarget(actor, row);
    const previous = toWorkloadGrantAuditRow(row);
    const actions = yield* resolveActions(row.workloadProvider, data.permission, data.actions);
    if (previous.permission === data.permission && sameActions(previous.actions, actions)) {
      return { ok: true, updated: false };
    }

    if (isWideningPublishUpdate(previous, data.permission, actions)) {
      yield* assertCanWidenGrant(row);
    }

    if (
      row.packageName !== null &&
      previous.permission === 'read' &&
      data.permission === 'publish'
    ) {
      yield* assertPublishGrantCapacity(row.packageName);
    }

    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    const results = yield* writeGrantUpdate({
      current: row,
      previous,
      permission: data.permission,
      actions,
      actor,
      eventId,
      now,
    });
    // Without any workload row the missing-grant guard cannot trip; the update
    // then matched nothing and, the grant being gone, nothing else was written.
    if (results.length === 0) {
      return yield* grantNotFound();
    }

    return { ok: true, updated: true };
  },
);

/**
 * Removes a workload grant; same permission rule as creating it. Missing grants are ignored.
 *
 * The workload's live tokens are revoked.
 */
export const deleteWorkloadGrantHandler = Effect.fn('workloadGrants.deleteWorkloadGrantHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(DeleteGrantSchema)(input);
    const actor = yield* (yield* CurrentUser).required;
    const row = yield* db('workloadGrants.find', (client) =>
      Effect.map(
        selectWorkloadGrantRows(client, sql`WHERE "npm_workload_grants"."id" = ${data.grantId}`),
        (result) => result[0],
      ),
    );
    if (row === undefined) {
      return { ok: true, deleted: false };
    }

    yield* assertCanManageTarget(actor, row);
    const eventId = yield* prefixedId('evt');
    const now = yield* nowSeconds;
    const results = yield* (yield* Database)
      .query('workloadGrants.deleteBatch', (client) =>
        Sql.batch(client, [
          client`INSERT INTO "npm_batch_guards" ("reason")
SELECT ${'workload_grant_delete_precondition'}
WHERE NOT (${actorCanManageWorkloadTargetCondition(actor.id, row)})`,
          // Both are queued before the delete, so nothing is written or revoked when the grant is
          // already gone.
          workloadGrantDeleteAuditStatement(client, {
            id: eventId,
            actor: { userId: actor.id, label: actor.email },
            grant: toWorkloadGrantAuditRow(row),
            now,
          }),
          revokeWorkloadSessionsStatement(
            client,
            row.workloadId,
            now,
            sql`EXISTS (SELECT 1 FROM "npm_workload_grants" WHERE "npm_workload_grants"."id" = ${row.id})`,
          ),
          Sql.rows(
            { id: npmWorkloadGrants.fields.id },
            client`DELETE FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${row.id}
RETURNING "id"`,
          ),
        ]),
      )
      .pipe(
        Effect.catchIf(isNpmBatchGuardViolation, () =>
          Effect.gen(function* () {
            const liveActor = yield* liveWorkloadActor(actor.id);
            yield* assertCanManageTarget(liveActor, row);
            return yield* new WorkloadError({
              reason: 'permission',
              message: 'Only administrators and owners can manage access.',
            });
          }),
        ),
        Effect.catchTag('DatabaseError', Effect.die),
      );
    const deleted = results[3];
    return { ok: true, deleted: Array.isArray(deleted) && deleted.length > 0 };
  },
);
