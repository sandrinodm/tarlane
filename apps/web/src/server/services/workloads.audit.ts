import type { Insert, WorkloadPermission, WorkloadProvider } from '@tarlane/db';
import type { DatabaseClient } from '@tarlane/db/d1';
import type { Fragment } from '@tarlane/db/sql';
import type { NpmGrantActions } from '@tarlane/trusted-publishing';

import { auditLogs, grantUpdateAuditSelect } from '@tarlane/db';
import { sql } from '@tarlane/db/sql';
import { csv } from 'effect/sql/Statement';

import type { AuditPayload } from './audit-logs.service.ts';

import { insertAuditRowWhere } from './audit-logs.service.ts';
import { grantAuditTarget } from './publish-grants.service.ts';

/**
 * Npm action flags of a workload grant; all false for read grants.
 */
export type WorkloadGrantActions = NpmGrantActions;

/**
 * Grant details named by `npm.workload_grant.*` audit events.
 */
export type WorkloadGrantAuditRow = {
  /**
   * Stable grant identifier.
   */
  id: string;

  /**
   * Workload holding the grant.
   */
  workloadId: string;

  /**
   * Display name of the workload.
   */
  workloadName: string;

  /**
   * OIDC provider of the workload.
   */
  provider: WorkloadProvider;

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
   * Permission on the covered packages.
   */
  permission: WorkloadPermission;

  /**
   * Npm actions allowed by a publish grant.
   */
  actions: WorkloadGrantActions;
};

/**
 * Dashboard actor recorded on workload audit events.
 */
export type WorkloadAuditActor = {
  /**
   * Dashboard user performing the change.
   */
  readonly userId: string;

  /**
   * Human-readable actor label, usually the email address.
   */
  readonly label: string;
};

/**
 * Input of a `workload.*` audit row.
 */
type WorkloadAuditInput = {
  /**
   * Audit row id, drawn from the `Ids` service by the caller.
   */
  readonly id: string;

  /**
   * Audit event type, a `workload.*` name.
   */
  readonly eventType: string;

  /**
   * Who made the change.
   */
  readonly actor: WorkloadAuditActor;

  /**
   * The workload the row describes.
   */
  readonly workload: {
    readonly id: string;
    readonly name: string;
    readonly provider: WorkloadProvider;
  };

  /**
   * Extra payload fields merged into the row.
   */
  readonly payload?: AuditPayload;

  /**
   * Time of the change, in Unix seconds.
   */
  readonly now: number;
};

/**
 * Builds one `workload.*` audit insert for a batch.
 */
export function workloadAuditStatement(client: DatabaseClient, input: WorkloadAuditInput) {
  return client`INSERT INTO "audit_logs" ${client.insert(workloadAuditRow(input))}`;
}

/**
 * Builds a `workload.*` audit insert that writes its row only while the workload still exists when
 * the statement runs, so a batch racing a delete does not record a change that never happened.
 */
export function workloadAuditStatementIfExists(client: DatabaseClient, input: WorkloadAuditInput) {
  const rowValues = new Map<string, unknown>(Object.entries(workloadAuditRow(input)));
  // `insert … select` lists every column in table order; bind each value
  // through its column so encoding matches a plain insert.
  const values = Object.keys(auditLogs.fields).map((key) => sql`${rowValues.get(key) ?? null}`);
  return client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${sql`SELECT ${csv(values)} WHERE EXISTS (SELECT 1 FROM "workloads" WHERE "workloads"."id" = ${input.workload.id})`}`;
}

/**
 * Values of a `workload.*` audit row.
 */
function workloadAuditRow(input: WorkloadAuditInput) {
  return {
    id: input.id,
    eventType: input.eventType,
    actorType: 'user',
    actorUserId: input.actor.userId,
    actorTokenId: null,
    actorLabel: input.actor.label,
    targetType: 'workload',
    targetId: input.workload.id,
    artifactKind: null,
    artifactName: null,
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: JSON.stringify({
      workloadId: input.workload.id,
      name: input.workload.name,
      provider: input.workload.provider,
      ...input.payload,
    }),
    createdAt: input.now,
  } satisfies Insert<typeof auditLogs>;
}

/**
 * Builds one `npm.workload_grant.*` audit insert for a batch.
 *
 * Target fields follow the member grant events (package artifact or organization) so the package
 * and organization activity views include them.
 */
export function workloadGrantAuditStatement(
  client: DatabaseClient,
  input: WorkloadGrantAuditInput,
) {
  return client`INSERT INTO "audit_logs" ${client.insert(workloadGrantAuditValues(input))}`;
}

/**
 * Input of a `npm.workload_grant.*` audit row.
 */
type WorkloadGrantAuditInput = {
  /**
   * Audit row id, drawn from the `Ids` service by the caller.
   */
  readonly id: string;

  /**
   * Audit event type of the grant change.
   */
  readonly eventType:
    | 'npm.workload_grant.create'
    | 'npm.workload_grant.update'
    | 'npm.workload_grant.delete';

  /**
   * Who made the change.
   */
  readonly actor: WorkloadAuditActor;

  /**
   * The grant the row describes.
   */
  readonly grant: WorkloadGrantAuditRow;

  /**
   * Extra payload fields merged into the row.
   */
  readonly extraPayload?: AuditPayload;

  /**
   * Time of the change, in Unix seconds.
   */
  readonly now: number;
};

/**
 * Values of a `npm.workload_grant.*` audit row.
 */
function workloadGrantAuditValues(input: WorkloadGrantAuditInput) {
  const { grant } = input;
  return {
    id: input.id,
    eventType: input.eventType,
    actorType: 'user',
    actorUserId: input.actor.userId,
    actorTokenId: null,
    actorLabel: input.actor.label,
    ...grantAuditTarget(grant.packageName, grant.organizationId),
    artifactReference: null,
    ipAddress: null,
    userAgent: null,
    payloadJson: JSON.stringify({
      grantId: grant.id,
      workloadId: grant.workloadId,
      workloadName: grant.workloadName,
      provider: grant.provider,
      packageName: grant.packageName,
      organizationId: grant.organizationId,
      organizationScope: grant.organizationScope,
      permission: grant.permission,
      actions: grant.actions,
      ...input.extraPayload,
    }),
    createdAt: input.now,
  } satisfies Insert<typeof auditLogs>;
}

/**
 * Builds the `npm.workload_grant.update` audit insert for a batch. Its `previous` field is read
 * from the grant row when the statement runs, so queue it before the update: a concurrent change
 * between the caller's read and the batch is then recorded as what was actually replaced. It writes
 * nothing when the grant does not exist or `onlyWhere` does not hold.
 */
export function workloadGrantUpdateAuditStatement(
  client: DatabaseClient,
  input: {
    /**
     * Audit row id, drawn from the `Ids` service by the caller.
     */
    readonly id: string;
    readonly actor: WorkloadAuditActor;

    /**
     * Grant details after the update.
     */
    readonly grant: WorkloadGrantAuditRow;

    /**
     * Condition on the stored grant; no row is written unless it holds when the statement runs.
     */
    readonly onlyWhere: Fragment;
    readonly now: number;
  },
) {
  const values = workloadGrantAuditValues({ ...input, eventType: 'npm.workload_grant.update' });
  return client`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${grantUpdateAuditSelect(values, input.grant.id)} AND ${input.onlyWhere}`;
}

/**
 * Builds the `npm.workload_grant.delete` audit insert for a batch that writes nothing when the
 * grant row has already been deleted. Queue it before the `DELETE` statement in the same batch.
 */
export function workloadGrantDeleteAuditStatement(
  client: DatabaseClient,
  input: {
    /**
     * Audit row id, drawn from the `Ids` service by the caller.
     */
    readonly id: string;
    readonly actor: WorkloadAuditActor;

    /**
     * Grant details being deleted.
     */
    readonly grant: WorkloadGrantAuditRow;
    readonly now: number;
  },
) {
  const values = workloadGrantAuditValues({ ...input, eventType: 'npm.workload_grant.delete' });
  return insertAuditRowWhere(
    client,
    values,
    sql`EXISTS (SELECT 1 FROM "npm_workload_grants" WHERE "npm_workload_grants"."id" = ${input.grant.id})`,
  );
}
