import type { DatabaseClient } from '@tarlane/db/d1';

import { CurrentUser } from '@/server/runtime/current-user.server.ts';
import { db } from '@/server/runtime/db.server.ts';
import { ResponseHeaders } from '@/server/runtime/request.server.ts';
import { scopeOfPackageName } from '@/server/services/publish-grants.service.ts';
import {
  parseWorkloadInput,
  selectWorkloadGrantRows,
  toWorkloadGrant,
  workloadIdentityLabel,
} from '@/server/services/workloads.service.ts';
import { npmWorkloadGrants, organizations, packages, publishGrants, workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { getWorkloadProviderAdapter } from '@tarlane/trusted-publishing';
import { Effect } from 'effect';

import type { WorkloadCandidate, WorkloadGrantTargetOption } from './model.ts';

import {
  assertCanManageTarget,
  GrantTargetSchema,
  GrantTargetSearchSchema,
  OrganizationGrantsSchema,
  PackageGrantsSchema,
  resolveTarget,
  WORKLOAD_GRANT_TARGET_LIMIT,
  WorkloadGrantsSchema,
} from './queries.server.ts';

/**
 * Cache header for responses that carry one user's grant data.
 */
const PRIVATE_NO_STORE = 'private, no-store';

/**
 * How many target searches run at the same time.
 */
const TARGET_SEARCH_CONCURRENCY = 2;

/**
 * Lists the workloads with access to a package, directly or through its organization; any signed-in
 * user.
 *
 * Input, signed-in user, then header and queries.
 */
export const getPackageWorkloadGrantsHandler = Effect.fn(
  'workloadGrants.getPackageWorkloadGrantsHandler',
)(function* (input: unknown) {
  const data = yield* parseWorkloadInput(PackageGrantsSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const scope = scopeOfPackageName(data.packageName);
  const organization =
    scope === null
      ? undefined
      : yield* db('organizations.findByScope', (client) =>
          Sql.first(
            { id: organizations.fields.id },
            client`SELECT "npm_organizations"."id"
FROM "npm_organizations"
WHERE "npm_organizations"."scope" = ${scope}`,
          ),
        );
  const condition =
    organization === undefined
      ? sql`"npm_workload_grants"."package_name" = ${data.packageName}`
      : Sql.or(
          sql`"npm_workload_grants"."package_name" = ${data.packageName}`,
          sql`"npm_workload_grants"."organization_id" = ${organization.id}`,
        );
  const rows = yield* db('workloadGrants.listForPackage', (client) =>
    selectWorkloadGrantRows(
      client,
      sql`WHERE ${condition} ORDER BY "workloads"."name" ASC, "npm_workload_grants"."id" ASC`,
    ),
  );
  return rows.map(toWorkloadGrant);
});

/**
 * Lists the workloads holding an organization grant; any signed-in user.
 */
export const getOrganizationWorkloadGrantsHandler = Effect.fn(
  'workloadGrants.getOrganizationWorkloadGrantsHandler',
)(function* (input: unknown) {
  const data = yield* parseWorkloadInput(OrganizationGrantsSchema)(input);
  yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const rows = yield* db('workloadGrants.listForOrganization', (client) =>
    selectWorkloadGrantRows(
      client,
      sql`WHERE "npm_workload_grants"."organization_id" = ${data.organizationId} ORDER BY "workloads"."name" ASC, "npm_workload_grants"."id" ASC`,
    ),
  );
  return rows.map(toWorkloadGrant);
});

/**
 * Lists the grants held by one workload; any signed-in user.
 */
export const getWorkloadGrantsHandler = Effect.fn('workloadGrants.getWorkloadGrantsHandler')(
  function* (input: unknown) {
    const data = yield* parseWorkloadInput(WorkloadGrantsSchema)(input);
    yield* (yield* CurrentUser).required;
    yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
    const rows = yield* db('workloadGrants.listByWorkload', (client) =>
      selectWorkloadGrantRows(
        client,
        sql`WHERE "npm_workload_grants"."workload_id" = ${data.workloadId} ORDER BY "npm_workload_grants"."package_name" ASC, "npm_organizations"."scope" ASC, "npm_workload_grants"."id" ASC`,
      ),
    );
    return rows.map(toWorkloadGrant);
  },
);

/**
 * Lists enabled workloads without a grant on a package or organization.
 *
 * Only users who may manage the target's access can ask: the signed-in user check and the
 * management check both run before the response header is set or the workload list is read.
 */
export const getWorkloadGrantCandidatesHandler = Effect.fn(
  'workloadGrants.getWorkloadGrantCandidatesHandler',
)(function* (input: unknown) {
  const data = yield* parseWorkloadInput(GrantTargetSchema)(input);
  const viewer = yield* (yield* CurrentUser).required;
  const target = yield* resolveTarget(data);
  yield* assertCanManageTarget(viewer, target);
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  const granted = yield* db('workloadGrants.listGrantedWorkloads', (client) =>
    Sql.rows(
      { workloadId: npmWorkloadGrants.fields.workloadId },
      client`SELECT "npm_workload_grants"."workload_id" AS "workloadId"
FROM "npm_workload_grants"
WHERE ${
        target.packageName === null
          ? sql`"npm_workload_grants"."organization_id" = ${target.organizationId ?? ''}`
          : sql`"npm_workload_grants"."package_name" = ${target.packageName}`
      }`,
    ),
  );
  const taken = new Set(granted.map((row) => row.workloadId));
  const rows = yield* db('workloads.listEnabled', (client) =>
    Sql.rows(
      {
        id: workloads.fields.id,
        name: workloads.fields.name,
        provider: workloads.fields.provider,
        origin: workloads.fields.origin,
        subjectOwnerLabel: workloads.fields.subjectOwnerLabel,
        subjectLabel: workloads.fields.subjectLabel,
        subjectOwnerId: workloads.fields.subjectOwnerId,
        subjectId: workloads.fields.subjectId,
      },
      client`SELECT "workloads"."id",
  "workloads"."name",
  "workloads"."provider",
  "workloads"."origin",
  "workloads"."subject_owner_label" AS "subjectOwnerLabel",
  "workloads"."subject_label" AS "subjectLabel",
  "workloads"."subject_owner_id" AS "subjectOwnerId",
  "workloads"."subject_id" AS "subjectId"
FROM "workloads"
WHERE "workloads"."enabled" = ${1}
ORDER BY "workloads"."name" ASC, "workloads"."id" ASC`,
    ),
  );
  return rows
    .filter((row) => !taken.has(row.id))
    .map((row): WorkloadCandidate => ({
      id: row.id,
      name: row.name,
      provider: row.provider,
      identityLabel: workloadIdentityLabel(row),
      origin: row.origin,
      supportsPublish: getWorkloadProviderAdapter(row.provider)?.supportsPublish === true,
    }));
});

/**
 * Searches packages and active organizations a workload can be granted access to.
 *
 * Administrators see everything; other users only targets they own (the same rule as managing
 * access). Results are capped and matched by substring.
 */
export const getWorkloadGrantTargetsHandler = Effect.fn(
  'workloadGrants.getWorkloadGrantTargetsHandler',
)(function* (input: unknown) {
  const data = yield* parseWorkloadInput(GrantTargetSearchSchema)(input ?? {});
  const viewer = yield* (yield* CurrentUser).required;
  yield* (yield* ResponseHeaders).set('cache-control', PRIVATE_NO_STORE);
  // A bound literal substring match: unlike LIKE, D1 does not cap the length of
  // the search text at 50 bytes, and nothing in it needs escaping.
  const query = (data.query ?? '').toLowerCase();
  const packageMatch =
    query === '' ? sql`1` : sql`instr(lower("npm_packages"."name"), ${query}) > 0`;
  const scopeMatch =
    query === '' ? sql`1` : sql`instr(lower("npm_organizations"."scope"), ${query}) > 0`;
  // Packages of an archived organization cannot receive grants.
  const outsideArchivedOrganization = sql`NOT EXISTS (SELECT 1 FROM "npm_organizations"
WHERE "npm_organizations"."status" = ${'archived'} AND substr("npm_packages"."name", 1, length("npm_organizations"."scope") + 1) = "npm_organizations"."scope" || '/')`;
  // Other users only see targets they own. Ownership is read through
  // subqueries keyed on the viewer id, so the statements bind a fixed number of
  // parameters however many packages or organizations the viewer owns (D1
  // rejects more than 100 per statement).
  const ownedBy = viewer.role === 'admin' ? null : viewer.id;
  const [organizationRows, packageRows] = yield* Effect.all(
    [
      db('organizations.searchActive', (client) =>
        Sql.rows(
          { id: organizations.fields.id, scope: organizations.fields.scope },
          client`SELECT "npm_organizations"."id", "npm_organizations"."scope"
FROM "npm_organizations"
WHERE ${Sql.and(
            sql`"npm_organizations"."status" = ${'active'}`,
            scopeMatch,
            ownedBy === null
              ? undefined
              : sql`"npm_organizations"."id" IN ${Sql.list(ownedOrganizationIds(client, ownedBy))}`,
          )}
ORDER BY "npm_organizations"."scope" ASC LIMIT ${WORKLOAD_GRANT_TARGET_LIMIT}`,
        ),
      ),
      db('packages.search', (client) =>
        Sql.rows(
          { name: packages.fields.name },
          client`SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE ${Sql.and(packageMatch, outsideArchivedOrganization, ownedBy === null ? undefined : ownedPackageCondition(client, ownedBy))}
ORDER BY "npm_packages"."name" ASC LIMIT ${WORKLOAD_GRANT_TARGET_LIMIT}`,
        ),
      ),
    ],
    { concurrency: TARGET_SEARCH_CONCURRENCY },
  );
  return [
    ...organizationRows.map((row): WorkloadGrantTargetOption => ({
      kind: 'organization',
      value: row.id,
      label: row.scope,
    })),
    ...packageRows.map((row): WorkloadGrantTargetOption => ({
      kind: 'package',
      value: row.name,
      label: row.name,
    })),
  ].slice(0, WORKLOAD_GRANT_TARGET_LIMIT);
});

/**
 * Subquery of the active organization ids a user owns. Grants on archived organizations authorize
 * nothing.
 */
function ownedOrganizationIds(client: DatabaseClient, userId: string) {
  return Sql.rows(
    { id: publishGrants.fields.organizationId },
    client`SELECT "npm_publish_grants"."organization_id" AS "id"
FROM "npm_publish_grants"
INNER JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_publish_grants"."organization_id"
WHERE (("npm_publish_grants"."user_id" = ${userId}) AND ("npm_publish_grants"."role" = ${'owner'}) AND ("npm_organizations"."status" = ${'active'}))`,
  );
}

/**
 * Matches packages a user owns directly or through an owned organization's scope (the package name
 * starts with `<scope>/`, as managing access checks).
 */
function ownedPackageCondition(client: DatabaseClient, userId: string) {
  return Sql.or(
    sql`"npm_packages"."name" IN ${sql`(SELECT "npm_publish_grants"."package_name" AS "name"
FROM "npm_publish_grants"
WHERE (("npm_publish_grants"."user_id" = ${userId}) AND ("npm_publish_grants"."role" = ${'owner'}) AND ("npm_publish_grants"."package_name" IS NOT NULL)))`}`,
    sql`EXISTS (SELECT "npm_organizations"."id"
FROM "npm_organizations"
WHERE (("npm_organizations"."id" IN ${Sql.list(ownedOrganizationIds(client, userId))}) AND (substr("npm_packages"."name", 1, length("npm_organizations"."scope") + 1) = "npm_organizations"."scope" || '/')))`,
  );
}

/**
 * Resolve ownership of existing grants independently of the filtered, paginated picker.
 */
export const ownedWorkloadGrantIds = Effect.fn('workloadGrants.ownedWorkloadGrantIds')(function* (
  workloadId: string,
  userId: string,
) {
  const rows = yield* db('npmWorkloadGrants.owned', (client) =>
    Sql.rows(
      { id: npmWorkloadGrants.fields.id },
      client`SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE (("npm_workload_grants"."workload_id" = ${workloadId}) AND ((("npm_workload_grants"."organization_id" IN ${Sql.list(ownedOrganizationIds(client, userId))}) OR ("npm_workload_grants"."package_name" IN ${sql`(SELECT "npm_packages"."name"
FROM "npm_packages"
WHERE ${ownedPackageCondition(client, userId)})`}))))`,
    ),
  );
  return rows.map((row) => row.id);
});
