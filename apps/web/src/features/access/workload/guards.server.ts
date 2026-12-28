import type { WorkloadGrantActions } from '@/server/services/workloads.service.ts';
import type { WorkloadPermission } from '@tarlane/db';

import { db } from '@/server/runtime/db.server.ts';
import {
  PUBLISH_GRANT_ARCHIVED_MESSAGE,
  scopeOfPackageName,
} from '@/server/services/publish-grants.service.ts';
import { invalidWorkloadInput, WorkloadError } from '@/server/services/workloads.service.ts';
import {
  NPM_REVISION_GUARD_CONSTRAINT,
  npmWorkloadGrants,
  packages,
  users,
  workloads,
} from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { CreateWorkloadGrantResult } from './model.ts';
import type { ResolvedTarget } from './queries.server.ts';

import {
  assertPublishGrantCapacity,
  MAX_GRANTS_PER_WORKLOAD,
  sameActions,
} from './queries.server.ts';

/**
 * Upper bound on the cause chain searched for a tripped `npm_batch_guards` constraint.
 */
const MAX_CAUSE_CHAIN_DEPTH = 10;

/**
 * Message shown when the grant a request names does not exist.
 */
const GRANT_NOT_FOUND_MESSAGE = 'Grant was not found.';

/**
 * The grant a workload already holds on a target, as `findExistingGrant` reads it.
 */
export type ExistingGrant = {
  /**
   * Identifier of the existing grant.
   */
  readonly id: string;

  /**
   * Permission the existing grant gives.
   */
  readonly permission: WorkloadPermission;

  /**
   * Stored flag: 1 when the grant allows publishing.
   */
  readonly allowPublish: number;

  /**
   * Stored flag: 1 when the grant allows staging.
   */
  readonly allowStage: number;

  /**
   * Stored flag: 1 when the grant allows changing dist-tags.
   */
  readonly allowDistTag: number;
};

/**
 * Builds the failure for a grant that does not exist.
 */
export const grantNotFound = () =>
  new WorkloadError({ reason: 'not_found', message: GRANT_NOT_FOUND_MESSAGE });

/**
 * Builds the failure for a workload that already holds the maximum number of grants.
 */
export const grantLimitReached = () =>
  new WorkloadError({
    reason: 'limit',
    message: `A workload can hold at most ${MAX_GRANTS_PER_WORKLOAD} grants.`,
  });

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
export function actorCanManageWorkloadTargetCondition(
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
export function targetOrganizationUnavailableCondition(target: {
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
 * Re-loads the actor's live role from D1 after an atomic batch guard aborts.
 */
export const liveWorkloadActor = Effect.fnUntraced(function* (actorId: string) {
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
 * Fails when the package or organization a target names does not exist.
 */
export const assertGrantTargetExists = Effect.fnUntraced(function* (target: ResolvedTarget) {
  const { packageName, organizationId, organizationScope } = target;
  if (packageName !== null) {
    const row = yield* db('packages.exists', (client) =>
      Sql.first(
        { name: packages.fields.name },
        client`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE "npm_packages"."name" = ${packageName}`,
      ),
    );
    if (row === undefined) {
      return yield* new WorkloadError({ reason: 'not_found', message: 'Package was not found.' });
    }
  }

  if (organizationId !== null && organizationScope === null) {
    return yield* new WorkloadError({
      reason: 'not_found',
      message: 'Organization was not found.',
    });
  }

  return undefined;
});

/**
 * Reads the workload that will receive the grant, failing when it does not exist.
 */
export const findGrantWorkload = Effect.fnUntraced(function* (workloadId: string) {
  const workload = yield* db('workloads.findForGrant', (client) =>
    Sql.first(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        provider: workloads.fields.provider,
        enabled: workloads.fields.enabled,
      },
      client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."provider",
  "workloads"."enabled"
FROM "workloads"
WHERE "workloads"."id" = ${workloadId}`,
    ),
  );
  if (workload === undefined) {
    return yield* new WorkloadError({ reason: 'not_found', message: 'Workload was not found.' });
  }

  return workload;
});

/**
 * Finds the workload's current grant on the package or organization a target names, if there is
 * one.
 */
export const findExistingGrant = Effect.fnUntraced(function* (
  workloadId: string,
  target: ResolvedTarget,
) {
  const { packageName, organizationId } = target;
  return yield* db('workloadGrants.findExisting', (client) =>
    Sql.first(
      {
        id: npmWorkloadGrants.fields.id,
        permission: npmWorkloadGrants.fields.permission,
        allowPublish: npmWorkloadGrants.fields.allowPublish,
        allowStage: npmWorkloadGrants.fields.allowStage,
        allowDistTag: npmWorkloadGrants.fields.allowDistTag,
      },
      client`SELECT "npm_workload_grants"."id",
  "npm_workload_grants"."permission",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag"
FROM "npm_workload_grants"
WHERE ${Sql.and(
        sql`"npm_workload_grants"."workload_id" = ${workloadId}`,
        packageName === null
          ? sql`"npm_workload_grants"."organization_id" = ${organizationId ?? ''}`
          : sql`"npm_workload_grants"."package_name" = ${packageName}`,
      )}`,
    ),
  );
});

/**
 * Returns the existing grant when it already matches the request, and reports a conflict when it
 * differs.
 */
export const existingGrantOutcome = Effect.fnUntraced(function* (
  existing: ExistingGrant,
  permission: WorkloadPermission,
  actions: WorkloadGrantActions,
) {
  const existingActions = {
    allowPublish: existing.allowPublish === 1,
    allowStage: existing.allowStage === 1,
    allowDistTag: existing.allowDistTag === 1,
  };
  if (existing.permission !== permission || !sameActions(existingActions, actions)) {
    return yield* new WorkloadError({
      reason: 'grant_conflict',
      message: `This workload already has ${existing.permission} access; change it instead.`,
    });
  }

  return { id: existing.id, created: false } satisfies CreateWorkloadGrantResult;
});

/**
 * Fails when the workload cannot take a new grant on the target: it is disabled, the organization
 * is archived, or a limit is already reached.
 */
export const assertCanAddGrant = Effect.fnUntraced(function* (
  workload: { readonly id: string; readonly enabled: number },
  target: ResolvedTarget,
  permission: WorkloadPermission,
) {
  if (workload.enabled !== 1) {
    return yield* invalidWorkloadInput("Disabled workloads can't receive new access grants.");
  }

  if (target.organizationArchived) {
    return yield* new WorkloadError({
      reason: 'archived',
      message: PUBLISH_GRANT_ARCHIVED_MESSAGE,
    });
  }

  if (target.packageName !== null && permission === 'publish') {
    yield* assertPublishGrantCapacity(target.packageName);
  }

  const held = yield* db('workloadGrants.countForWorkload', (client) =>
    Sql.first(
      { total: Schema.Number },
      client`SELECT count(*) AS "total"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${workload.id}`,
    ),
  );
  if ((held?.total ?? 0) >= MAX_GRANTS_PER_WORKLOAD) {
    return yield* grantLimitReached();
  }

  return undefined;
});
