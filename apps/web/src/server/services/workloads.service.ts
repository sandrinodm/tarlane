import type { WorkloadPermission, WorkloadProvider } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';

import { npmWorkloadGrants, organizations, tokens, users, workloads } from '@tarlane/db';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { Effect, Schema } from 'effect';

import type { WorkloadGrantActions, WorkloadGrantAuditRow } from './workloads.audit.ts';

import { db } from '../runtime/db.server.ts';

export {
  workloadAuditStatement,
  workloadAuditStatementIfExists,
  workloadGrantAuditStatement,
  workloadGrantDeleteAuditStatement,
  workloadGrantUpdateAuditStatement,
} from './workloads.audit.ts';
export type { WorkloadGrantActions, WorkloadGrantAuditRow } from './workloads.audit.ts';
export {
  canonicalStoredClaimsJson,
  findWorkloadWithIdentity,
  genericWorkloadFailure,
  invalidWorkloadInput,
  normalizeWorkloadInput,
  parseWorkloadInput,
  resolveWorkloadIdentity,
  workloadConflict,
  WorkloadError,
} from './workloads.validation.ts';

/**
 * Effect SQL database surface used by workload statements and lookups.
 */
type ServiceDb = DatabaseClient;

/**
 * One npm workload grant with the workload and target it connects.
 */
export type WorkloadGrant = {
  /**
   * Stable grant identifier (`wg_…`, or a migrated trusted publisher id).
   */
  id: string;

  /**
   * Workload receiving access.
   */
  workloadId: string;

  /**
   * Display name of the workload.
   */
  workloadName: string;

  /**
   * OIDC provider of the workload.
   */
  workloadProvider: WorkloadProvider;

  /**
   * Whether the workload is enabled; disabled workloads never match an exchange.
   */
  workloadEnabled: boolean;

  /**
   * Short identity of the workload, such as `acme/widget` or `team-slug/project`.
   */
  workloadIdentityLabel: string;

  /**
   * Package covered by a direct package grant; null for organization grants.
   */
  packageName: string | null;

  /**
   * Organization covered by an organization grant; null for package grants.
   */
  organizationId: string | null;

  /**
   * Npm scope of the covered organization; null for package grants.
   */
  organizationScope: string | null;

  /**
   * Display name of the covered organization; null for package grants.
   */
  organizationName: string | null;

  /**
   * Whether the covered organization is archived; archived organization grants authorize nothing.
   */
  organizationArchived: boolean;

  /**
   * Permission on the covered packages.
   */
  permission: WorkloadPermission;

  /**
   * Npm actions allowed by a publish grant; all false for read grants.
   */
  actions: WorkloadGrantActions;

  /**
   * Email of the user, or name of the `npm trust` token, that created the grant; null when unknown.
   */
  grantedByLabel: string | null;

  /**
   * Unix timestamp for when the grant was created.
   */
  createdAt: number;

  /**
   * Unix timestamp for the most recent grant change.
   */
  updatedAt: number;
};

/**
 * Builds a short display identity from workload labels, falling back to immutable ids.
 */
export function workloadIdentityLabel(row: {
  readonly subjectOwnerLabel: string | null;
  readonly subjectLabel: string | null;
  readonly subjectOwnerId: string;
  readonly subjectId: string;
}): string {
  if (row.subjectOwnerLabel !== null && row.subjectLabel !== null) {
    return `${row.subjectOwnerLabel}/${row.subjectLabel}`;
  }

  return row.subjectLabel ?? `${row.subjectOwnerId}/${row.subjectId}`;
}

/**
 * Converts stored 0/1 action columns into grant action flags.
 */
function grantActionsFromRow(row: {
  readonly allowPublish: number;
  readonly allowStage: number;
  readonly allowDistTag: number;
}): WorkloadGrantActions {
  return {
    allowPublish: row.allowPublish === 1,
    allowStage: row.allowStage === 1,
    allowDistTag: row.allowDistTag === 1,
  };
}

/**
 * Converts grant action flags into stored 0/1 action columns; read grants store none.
 */
export function grantActionColumns(permission: WorkloadPermission, actions: WorkloadGrantActions) {
  const enabled = permission === 'publish';
  return {
    allowPublish: enabled && actions.allowPublish ? 1 : 0,
    allowStage: enabled && actions.allowStage ? 1 : 0,
    allowDistTag: enabled && actions.allowDistTag ? 1 : 0,
  };
}

/**
 * Selects workload grant rows joined with workload, organization, and granter details.
 */
export function selectWorkloadGrantRows(client: ServiceDb, suffix: Sql.Fragment = sql``) {
  return Sql.rows(
    {
      id: npmWorkloadGrants.fields.id,
      workloadId: npmWorkloadGrants.fields.workloadId,
      workloadName: workloads.fields.name,
      workloadProvider: workloads.fields.provider,
      workloadEnabled: workloads.fields.enabled,
      subjectOwnerLabel: workloads.fields.subjectOwnerLabel,
      subjectLabel: workloads.fields.subjectLabel,
      subjectOwnerId: workloads.fields.subjectOwnerId,
      subjectId: workloads.fields.subjectId,
      packageName: npmWorkloadGrants.fields.packageName,
      organizationId: npmWorkloadGrants.fields.organizationId,
      organizationScope: Schema.NullOr(organizations.fields.scope),
      organizationName: Schema.NullOr(organizations.fields.displayName),
      organizationStatus: Schema.NullOr(organizations.fields.status),
      permission: npmWorkloadGrants.fields.permission,
      allowPublish: npmWorkloadGrants.fields.allowPublish,
      allowStage: npmWorkloadGrants.fields.allowStage,
      allowDistTag: npmWorkloadGrants.fields.allowDistTag,
      grantedByEmail: Schema.NullOr(users.fields.email),
      grantedByTokenName: Schema.NullOr(tokens.fields.name),
      createdAt: npmWorkloadGrants.fields.createdAt,
      updatedAt: npmWorkloadGrants.fields.updatedAt,
    },
    client`SELECT "npm_workload_grants"."id",
  "npm_workload_grants"."workload_id" AS "workloadId",
  "workloads"."name" AS "workloadName",
  "workloads"."provider" AS "workloadProvider",
  "workloads"."enabled" AS "workloadEnabled",
  "workloads"."subject_owner_label" AS "subjectOwnerLabel",
  "workloads"."subject_label" AS "subjectLabel",
  "workloads"."subject_owner_id" AS "subjectOwnerId",
  "workloads"."subject_id" AS "subjectId",
  "npm_workload_grants"."package_name" AS "packageName",
  "npm_workload_grants"."organization_id" AS "organizationId",
  "npm_organizations"."scope" AS "organizationScope",
  "npm_organizations"."display_name" AS "organizationName",
  "npm_organizations"."status" AS "organizationStatus",
  "npm_workload_grants"."permission",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag",
  "users"."email" AS "grantedByEmail",
  "npm_tokens"."name" AS "grantedByTokenName",
  "npm_workload_grants"."created_at" AS "createdAt",
  "npm_workload_grants"."updated_at" AS "updatedAt"
FROM "npm_workload_grants"
INNER JOIN "workloads" ON "workloads"."id" = "npm_workload_grants"."workload_id"
LEFT JOIN "npm_organizations" ON "npm_organizations"."id" = "npm_workload_grants"."organization_id"
LEFT JOIN "users" ON "users"."id" = "npm_workload_grants"."granted_by_user_id"
LEFT JOIN "npm_tokens" ON "npm_tokens"."id" = "npm_workload_grants"."granted_by_token_id" ${suffix}`,
  );
}

/**
 * Raw grant row returned by `selectWorkloadGrantRows`.
 */
export type WorkloadGrantRow = Effect.Success<ReturnType<typeof selectWorkloadGrantRows>>[number];

/**
 * Projects a joined grant row for the dashboard.
 */
export function toWorkloadGrant(row: WorkloadGrantRow): WorkloadGrant {
  return {
    id: row.id,
    workloadId: row.workloadId,
    workloadName: row.workloadName,
    workloadProvider: row.workloadProvider,
    workloadEnabled: row.workloadEnabled === 1,
    workloadIdentityLabel: workloadIdentityLabel(row),
    packageName: row.packageName,
    organizationId: row.organizationId,
    organizationScope: row.organizationScope,
    organizationName: row.organizationName,
    organizationArchived: row.organizationStatus === 'archived',
    permission: row.permission,
    actions: grantActionsFromRow(row),
    grantedByLabel: row.grantedByEmail ?? row.grantedByTokenName ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Projects a joined grant row into the details its audit events name.
 */
export function toWorkloadGrantAuditRow(row: WorkloadGrantRow): WorkloadGrantAuditRow {
  return {
    id: row.id,
    workloadId: row.workloadId,
    workloadName: row.workloadName,
    provider: row.workloadProvider,
    packageName: row.packageName,
    organizationId: row.organizationId,
    organizationScope: row.organizationScope,
    permission: row.permission,
    actions: grantActionsFromRow(row),
  };
}

/**
 * Loads the workload grants matching a condition, with the details their audit events name.
 */
export const loadWorkloadGrantsForAudit = Effect.fn('Workloads.loadWorkloadGrantsForAudit')(
  function* (condition: Fragment) {
    const rows = yield* db('workloadGrants.listForAudit', (client) =>
      selectWorkloadGrantRows(client, sql`WHERE ${condition}`),
    );
    return rows.map(toWorkloadGrantAuditRow);
  },
);

/**
 * Builds the statement that revokes every live OIDC session token a workload contributed to
 * (publish and install sessions alike).
 *
 * Queue it before any statement that deletes the workload: deleting the workload cascades away the
 * session links this statement looks up. It returns the revoked token ids so callers can count
 * them. With `onlyWhere`, it revokes nothing unless that condition holds when the statement runs.
 */
export function revokeWorkloadSessionsStatement(
  client: ServiceDb,
  workloadId: string,
  now: number,
  onlyWhere?: Sql.Fragment,
) {
  return Sql.rows(
    { id: tokens.fields.id },
    client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE ${Sql.and(liveWorkloadSessionCondition(workloadId, now), onlyWhere)}
RETURNING "id"`,
  );
}

/**
 * Counts the live OIDC session tokens a workload contributed to.
 */
export const countLiveWorkloadSessions = Effect.fn('Workloads.countLiveWorkloadSessions')(
  function* (workloadId: string, now: number) {
    const rows = yield* db('workloadSessions.listLive', (client) =>
      Sql.rows(
        { id: tokens.fields.id },
        client`SELECT "npm_tokens"."id"
FROM "npm_tokens"
WHERE ${liveWorkloadSessionCondition(workloadId, now)}`,
      ),
    );
    return rows.length;
  },
);

/**
 * Matches unrevoked, unexpired OIDC session tokens linked to a workload.
 */
function liveWorkloadSessionCondition(workloadId: string, now: number) {
  return Sql.and(
    sql`"npm_tokens"."kind" = ${'oidc_session'}`,
    sql`"npm_tokens"."revoked_at" IS NULL`,
    sql`"npm_tokens"."expires_at" > ${now}`,
    sql`"npm_tokens"."id" IN ${sql`(SELECT "npm_oidc_session_workloads"."token_id" AS "tokenId"
FROM "npm_oidc_session_workloads"
WHERE "npm_oidc_session_workloads"."workload_id" = ${workloadId})`}`,
  );
}

/**
 * Builds the statement that revokes the live OIDC session tokens of every workload holding a grant
 * on an organization.
 */
export function revokeOrganizationWorkloadSessionsStatement(
  client: ServiceDb,
  organizationId: string,
  now: number,
) {
  return client`UPDATE "npm_tokens" SET "revoked_at" = ${now}, "updated_at" = ${now}
WHERE (("npm_tokens"."kind" = ${'oidc_session'}) AND ("npm_tokens"."revoked_at" IS NULL) AND ("npm_tokens"."expires_at" > ${now}) AND ("npm_tokens"."id" IN ${sql`(SELECT "npm_oidc_session_workloads"."token_id" AS "tokenId"
FROM "npm_oidc_session_workloads"
INNER JOIN "npm_workload_grants" ON "npm_workload_grants"."workload_id" = "npm_oidc_session_workloads"."workload_id"
WHERE "npm_workload_grants"."organization_id" = ${organizationId})`}))`;
}
