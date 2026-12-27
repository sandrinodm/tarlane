import type { Fragment } from '@tarlane/db/sql';

import { sql } from '@tarlane/db/sql';
import { Schema, Struct } from 'effect';
import { csv } from 'effect/sql/Statement';

import type { Insert } from '../../shared.ts';

import { auditLogs } from '../../audit-logs/index.ts';
import { table } from '../../shared.ts';

/**
 * Permissions a workload can hold on npm packages.
 *
 * `read` installs packages; `publish` also publishes with the npm actions enabled on the grant, and
 * implies `read`.
 */
export const workloadPermissions = ['read', 'publish'] as const;

/**
 * Permission a workload holds through a grant.
 */
export type WorkloadPermission = (typeof workloadPermissions)[number];

/**
 * Npm access granted to workloads.
 *
 * Each row covers either one package or every package in an organization's scope. Publish grants
 * carry npm's trusted publisher actions: direct publish (`createPackage`), staged publish
 * (`createStagedPackage`), and dist-tag management (`manageDistTags`). Read grants have every
 * action disabled.
 */
export const npmWorkloadGrants = table(
  'npm_workload_grants',
  {
    /**
     * Stable grant identifier (`wg_…`); grants migrated from trusted publishers keep their former
     * id.
     */
    id: Schema.String,

    /**
     * Workload receiving access; grants are removed with the workload.
     */
    workloadId: Schema.String,

    /**
     * Package covered by a package grant; null for organization grants.
     */
    packageName: Schema.NullOr(Schema.String),

    /**
     * Organization whose scope is covered by an organization grant; null for package grants.
     */
    organizationId: Schema.NullOr(Schema.String),

    /**
     * Permission on the covered packages: `read` or `publish`.
     */
    permission: Schema.Literals(workloadPermissions),

    /**
     * Boolean flag allowing direct publishes (npm `createPackage`).
     */
    allowPublish: Schema.Int,

    /**
     * Boolean flag allowing staged publishes (npm `createStagedPackage`).
     */
    allowStage: Schema.Int,

    /**
     * Boolean flag allowing dist-tag changes (npm `manageDistTags`).
     */
    allowDistTag: Schema.Int,

    /**
     * Administrator or owner who created the grant, kept null after that user is removed.
     */
    grantedByUserId: Schema.NullOr(Schema.String),

    /**
     * Registry token that created the grant through `npm trust`, kept null after that token is
     * removed.
     */
    grantedByTokenId: Schema.NullOr(Schema.String),

    /**
     * Unix timestamp for when the grant was created.
     */
    createdAt: Schema.Int,

    /**
     * Unix timestamp for the most recent grant change.
     */
    updatedAt: Schema.Int,
  },
  ['allowPublish', 'allowStage', 'allowDistTag', 'createdAt', 'updatedAt'],
);

/**
 * SQL condition that is true when a new grant would exceed a capacity limit: the workload (when
 * given) already holds `maxPerWorkload` grants, or (for a direct package publish grant) the package
 * already has `maxPublishPerPackage` publish grants.
 *
 * Use it in the `WHERE` of a guard statement queued first in the batch that inserts the grant
 * (`UPDATE workloads SET auth_version = -1 WHERE ...`, see `isWorkloadGuardViolation`), so the
 * count and the insert are one atomic batch and concurrent inserts cannot exceed the limits.
 */
export function grantCapacityExceeded(input: {
  workloadId: string | null;
  publishPackageName: string | null;
  maxPerWorkload: number;
  maxPublishPerPackage: number;
}) {
  const perWorkload =
    input.workloadId === null
      ? null
      : sql`(SELECT count(*) FROM npm_workload_grants WHERE workload_id = ${input.workloadId}) >= ${input.maxPerWorkload}`;
  const perPackage =
    input.publishPackageName === null
      ? null
      : sql`(SELECT count(*) FROM npm_workload_grants WHERE package_name = ${input.publishPackageName} AND permission = 'publish') >= ${input.maxPublishPerPackage}`;
  if (perWorkload !== null && perPackage !== null) {
    return sql`(${perWorkload} OR ${perPackage})`;
  }

  return perWorkload ?? perPackage ?? sql`0`;
}

/**
 * `WHERE` clause for a guard statement that aborts the batch when a grant the batch updates is
 * missing (deleted, or removed with its workload, after the caller read it).
 *
 * Queue `UPDATE workloads SET auth_version = -1 WHERE <this>` after every other statement of the
 * batch. It matches one existing workload row whenever the grant is gone, so it trips even when the
 * grant's own workload was deleted too. It matches nothing only when no workload exists at all; the
 * batch then wrote nothing for the grant either, which the caller detects from the rows its grant
 * update returned.
 */
export function workloadGrantMissing(grantId: string) {
  return sql`rowid = (SELECT min(rowid) FROM workloads) AND NOT EXISTS (SELECT 1 FROM "npm_workload_grants" WHERE "npm_workload_grants"."id" = ${grantId})`;
}

/**
 * Renders a 0/1 grant column as a JSON boolean.
 */
function grantBooleanFlagSql(column: Fragment): Fragment {
  return sql`json(CASE WHEN ${column} = 1 THEN 'true' ELSE 'false' END)`;
}

/**
 * `SELECT` for `INSERT INTO audit_logs (...)` that writes a grant update audit row whose `previous`
 * field describes the grant row as it is when the statement runs, not as the caller read it
 * earlier.
 *
 * `row.payloadJson` is the payload without `previous`; the statement appends `previous: {
 * permission, actions: { allowPublish, allowStage, allowDistTag } }` read from the current row.
 * Queue it before the update in the same batch. It writes nothing when the grant is missing.
 */
export function grantUpdateAuditSelect(row: Insert<typeof auditLogs>, grantId: string): Fragment {
  const previous = sql`json_object('permission', "npm_workload_grants"."permission", 'actions', json_object('allowPublish', ${grantBooleanFlagSql(sql`"npm_workload_grants"."allow_publish"`)}, 'allowStage', ${grantBooleanFlagSql(sql`"npm_workload_grants"."allow_stage"`)}, 'allowDistTag', ${grantBooleanFlagSql(sql`"npm_workload_grants"."allow_dist_tag"`)}))`;
  // `insert … select` lists every column in table order, so the database never fills in a default:
  // repeat the defaults here for the columns a caller may omit.
  const columns = Struct.keys(auditLogs.fields).map((key) => {
    if (key === 'payloadJson') {
      return sql`json_set(${row.payloadJson ?? '{}'}, '$.previous', ${previous})`;
    }

    if (key === 'createdAt' && row.createdAt === undefined) {
      return sql`unixepoch()`;
    }

    return sql`${row[key] ?? (key === 'actorType' ? 'system' : null)}`;
  });
  return sql`SELECT ${csv(columns)} FROM npm_workload_grants WHERE id = ${grantId}`;
}
