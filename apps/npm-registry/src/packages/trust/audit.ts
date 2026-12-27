import type { auditLogs, Insert } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { JsonObject } from '@tarlane/npm';
import type { NpmGrantActions } from '@tarlane/trusted-publishing';

import { generatePrefixedId, grantCapacityExceeded, npmWorkloadGrants } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import {
  MAX_GRANTS_PER_WORKLOAD,
  MAX_PUBLISH_GRANTS_PER_PACKAGE,
  MAX_WORKLOADS,
} from '@tarlane/trusted-publishing';
import { Effect, Schema } from 'effect';

import type { ManagementActor } from '../management/index.ts';
import type { TrustPlan } from './helpers.ts';

import { RegistryError } from '../../runtime/errors.ts';

/**
 * Most direct publish grants one package may have; shared with the dashboard.
 */
const MAX_TRUSTED_PUBLISHERS_PER_PACKAGE = MAX_PUBLISH_GRANTS_PER_PACKAGE;

/**
 * Encoder serializing JSON payloads without calling global `JSON.stringify` in Effect code.
 */
const encodeTrustJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Context shared by the audit rows of one `npm trust` change.
 */
export type TrustAuditContext = {
  /**
   * Workload the change applies to.
   */
  workload: { id: string; name: string };

  /**
   * Calling token.
   */
  actor: ManagementActor;

  /**
   * Unix timestamp of the change.
   */
  now: number;
};

/**
 * Fails before any write when the request would exceed a limit: direct publish grants per package,
 * grants per workload, or workloads per installation.
 */
export const assertCapacity = Effect.fnUntraced(function* (
  packageName: string,
  plans: ReadonlyArray<TrustPlan>,
) {
  const existingCount = yield* countDirectPublishGrants(packageName);
  const added = plans.filter(
    (plan) => plan.grant === null || plan.grant.permission === 'read',
  ).length;
  if (existingCount + added > MAX_TRUSTED_PUBLISHERS_PER_PACKAGE) {
    return yield* packageCapacityExceeded();
  }

  const created = plans.filter((plan) => plan.workload === null).length;
  if (created > 0 && (yield* countWorkloads()) + created > MAX_WORKLOADS) {
    return yield* workloadLimitReached();
  }

  for (const plan of plans) {
    if (
      plan.workload !== null &&
      plan.grant === null &&
      (yield* countWorkloadGrants(plan.workload.id)) >= MAX_GRANTS_PER_WORKLOAD
    ) {
      return yield* workloadGrantLimitReached();
    }
  }

  return undefined;
});

/**
 * Guard statement queued first in a grant write: aborts the whole batch when the workload or the
 * package is at its capacity.
 */
export function grantCapacityGuard(
  db: DatabaseClient,
  workloadId: string,
  packageName: string,
  limits: { workload: boolean; package: boolean; existingGrantId?: string },
) {
  return db`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${Sql.and(
    sql`"workloads"."id" = ${workloadId}`,
    limits.existingGrantId === undefined
      ? undefined
      : sql`NOT EXISTS (SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."id" = ${limits.existingGrantId}) AND ("npm_workload_grants"."permission" = ${'publish'})))`,
    grantCapacityExceeded({
      workloadId: limits.workload ? workloadId : null,
      publishPackageName: limits.package ? packageName : null,
      maxPerWorkload: MAX_GRANTS_PER_WORKLOAD,
      maxPublishPerPackage: MAX_PUBLISH_GRANTS_PER_PACKAGE,
    }),
  )}`;
}

/**
 * Builds the 400 for a write batch a capacity guard refused twice.
 */
export const capacityFailure = Effect.fnUntraced(function* (plans: ReadonlyArray<TrustPlan>) {
  for (const plan of plans) {
    if (plan.grant !== null && !(yield* grantExists(plan.grant.id))) {
      return yield* trustChanged();
    }
  }

  if (plans.some((plan) => plan.workload === null) && (yield* countWorkloads()) >= MAX_WORKLOADS) {
    return yield* workloadLimitReached();
  }

  for (const plan of plans) {
    if (
      plan.workload !== null &&
      plan.grant === null &&
      (yield* countWorkloadGrants(plan.workload.id)) >= MAX_GRANTS_PER_WORKLOAD
    ) {
      return yield* workloadGrantLimitReached();
    }
  }

  return yield* packageCapacityExceeded();
});

/**
 * Builds a `npm.workload_grant.*` audit row targeting the package.
 */
export function grantAuditRow(options: {
  context: TrustAuditContext & { packageName: string; provider: string };
  grantId: string;
  eventType: string;
  actions: NpmGrantActions;
  extra: JsonObject;
}) {
  const { context, grantId, eventType, actions, extra } = options;
  return {
    ...actorFields(context),
    eventType,
    targetType: 'artifact',
    targetId: context.packageName,
    artifactKind: 'npm_package',
    artifactName: context.packageName,
    payloadJson: encodeTrustJson({
      grantId,
      workloadId: context.workload.id,
      workloadName: context.workload.name,
      provider: context.provider,
      packageName: context.packageName,
      organizationId: null,
      organizationScope: null,
      permission: 'publish',
      actions,
      via: 'npm_trust',
      ...extra,
    }),
  } satisfies Insert<typeof auditLogs>;
}

/**
 * Builds a `workload.*` audit row targeting the workload.
 */
export function workloadAuditRow(
  context: TrustAuditContext,
  eventType: string,
  payload: JsonObject,
) {
  return {
    ...actorFields(context),
    eventType,
    targetType: 'workload',
    targetId: context.workload.id,
    artifactKind: null,
    artifactName: null,
    payloadJson: encodeTrustJson(payload),
  } satisfies Insert<typeof auditLogs>;
}

/**
 * Builds the 409 for an identity held by a disabled workload.
 */
export function trustDisabled(): RegistryError {
  return RegistryError.create(
    409,
    'conflict',
    'a disabled workload with this identity exists; ask an administrator to enable it',
    'E_TRUST_DISABLED',
  );
}

/**
 * Builds the 409 for a request whose grant or workload was removed concurrently twice in a row.
 */
export function trustChanged(): RegistryError {
  return RegistryError.create(
    409,
    'conflict',
    'trusted publisher configuration changed concurrently; try again',
    'E_TRUST_CONFLICT',
  );
}

/**
 * Builds the 409 for a configuration that already exists.
 */
export function trustExists(): RegistryError {
  return RegistryError.create(
    409,
    'conflict',
    'trusted publisher configuration already exists',
    'E_TRUST_EXISTS',
  );
}

/**
 * Builds a 400 failure for malformed trust configuration.
 */
export function invalidConfig(reason: string): RegistryError {
  return RegistryError.create(400, 'trust_invalid', reason, 'E_TRUST_INVALID');
}

/**
 * Counts the package's direct publish grants, whether or not the workload holding them is enabled.
 */
const countDirectPublishGrants = Effect.fnUntraced(function* (packageName: string) {
  const database = yield* Database;
  const rows = yield* database.query('trust.countGrants', (db) =>
    Sql.rows(
      { id: npmWorkloadGrants.fields.id },
      db`SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."package_name" = ${packageName}) AND ("npm_workload_grants"."permission" = ${'publish'}))`,
    ),
  );
  return rows.length;
});

/**
 * Whether a grant still exists.
 */
const grantExists = Effect.fnUntraced(function* (grantId: string) {
  const database = yield* Database;
  const row = yield* database.query('trust.grantExists', (db) =>
    Sql.first(
      { id: npmWorkloadGrants.fields.id },
      db`SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${grantId}`,
    ),
  );
  return row !== undefined;
});

/**
 * Counts every workload of the installation.
 */
const countWorkloads = Effect.fnUntraced(function* () {
  const database = yield* Database;
  const row = yield* database.query('trust.countWorkloads', (db) =>
    Sql.first(
      { total: Schema.Number },
      db`SELECT count(*) AS "total"
FROM "workloads"`,
    ),
  );
  return row?.total ?? 0;
});

/**
 * Counts the grants a workload holds.
 */
const countWorkloadGrants = Effect.fnUntraced(function* (workloadId: string) {
  const database = yield* Database;
  const row = yield* database.query('trust.countWorkloadGrants', (db) =>
    Sql.first(
      { total: Schema.Number },
      db`SELECT count(*) AS "total"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${workloadId}`,
    ),
  );
  return row?.total ?? 0;
});

/**
 * Audit fields attributing a change to the calling token.
 */
function actorFields(context: TrustAuditContext) {
  return {
    id: generatePrefixedId('evt'),
    actorType: 'token' as const,
    actorTokenId: context.actor.tokenId,
    actorLabel: context.actor.label,
    artifactReference: null,
    ipAddress: context.actor.ipAddress,
    userAgent: context.actor.userAgent,
    createdAt: context.now,
  };
}

/**
 * Builds the 400 for a package at its trusted publisher limit.
 */
function packageCapacityExceeded(): RegistryError {
  return invalidConfig(
    `a package can have at most ${MAX_TRUSTED_PUBLISHERS_PER_PACKAGE} trusted publishers, ` +
      'including disabled workloads',
  );
}

/**
 * Builds the 400 for an installation at its workload limit.
 */
function workloadLimitReached(): RegistryError {
  return invalidConfig(`Tarlane supports at most ${MAX_WORKLOADS} workloads`);
}

/**
 * Builds the 400 for a workload at its grant limit.
 */
function workloadGrantLimitReached(): RegistryError {
  return invalidConfig(`a workload can hold at most ${MAX_GRANTS_PER_WORKLOAD} grants`);
}
