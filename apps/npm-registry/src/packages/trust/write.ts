import type { DatabaseClient } from '@tarlane/db/d1';
import type { BatchItem } from '@tarlane/db/sql';

import { generatePrefixedId, grantUpdateAuditSelect, workloadCapacityExceeded } from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { jsonValue } from '@tarlane/npm';
import { defaultWorkloadName, MAX_WORKLOADS } from '@tarlane/trusted-publishing';
import { Effect } from 'effect';

import type { ManagementActor } from '../management/index.ts';
import type { ExistingGrant, ExistingWorkload, TrustPlan } from './helpers.ts';
import type { TrustedPublisherConfig } from './index.ts';

import { revokeWorkloadSessionsStatements } from '../../oidc/workloads.ts';
import { grantAuditRow, grantCapacityGuard, workloadAuditRow } from './helpers.ts';

/**
 * Inputs required to write a batch of trusted publisher plans.
 */
export type WriteTrustPlansInput = {
  /**
   * Package receiving the trusted publisher grants.
   */
  packageName: string;

  /**
   * Planned workload/grant changes for the request.
   */
  plans: ReadonlyArray<TrustPlan>;

  /**
   * OIDC audience snapshotted on newly created workloads.
   */
  audience: string;

  /**
   * Calling token recorded in audit logs.
   */
  actor: ManagementActor;

  /**
   * Current Unix timestamp in seconds.
   */
  now: number;

  /**
   * When true, runs only the snapshot guards to verify a refusal against live state.
   */
  confirmOnly: boolean;
};

/**
 * Batch statements and response entry produced for one package publish grant write.
 */
type GrantWritePlan = {
  /**
   * Statements inserting or updating the grant and its audit log.
   */
  grantStatements: Array<BatchItem>;

  /**
   * Response configuration returned to the `npm trust` caller.
   */
  createdConfig: TrustedPublisherConfig;
};

/**
 * Writes the plans in one atomic D1 batch. Snapshot checks run before any grant edits, as those
 * edits can increment the workload version within the batch. A duplicate or disabled decision is
 * checked by the same batch before it is returned.
 */
export const writeTrustPlans = Effect.fnUntraced(function* (input: WriteTrustPlansInput) {
  const database = yield* Database;
  const created: Array<TrustedPublisherConfig> = [];
  yield* database.query('trust.write', (db) => {
    const statements = buildTrustBatchStatements(db, input, created);
    const [first, ...rest] = statements;
    if (first === undefined) {
      return Effect.void;
    }

    return Effect.asVoid(Sql.batch(db, [first, ...rest]));
  });
  return created;
});

/**
 * Builds the ordered list of snapshot guard, workload, grant, and audit statements for a trust
 * write batch.
 */
function buildTrustBatchStatements(
  db: DatabaseClient,
  input: WriteTrustPlansInput,
  created: Array<TrustedPublisherConfig>,
): Array<BatchItem> {
  const statements: Array<BatchItem> = [];
  for (const plan of input.plans) {
    if (plan.workload !== null) {
      statements.push(trustSnapshotGuard(db, input.packageName, plan.workload, plan.grant));
    }
  }

  if (input.confirmOnly) {
    return statements;
  }

  for (const plan of input.plans) {
    const workload = plan.workload ?? {
      id: generatePrefixedId('wl'),
      name: defaultWorkloadName(plan.config),
    };
    if (plan.workload === null) {
      statements.push(...buildNewWorkloadStatements(db, input, plan, workload));
    }

    const { grantStatements, createdConfig } = buildGrantWriteStatements(db, input, plan, workload);
    statements.push(...grantStatements);
    created.push(createdConfig);
  }

  return statements;
}

/**
 * Builds the capacity guard, insert, and audit statements for a newly created `npm_trust` workload.
 */
function buildNewWorkloadStatements(
  db: DatabaseClient,
  input: WriteTrustPlansInput,
  plan: TrustPlan,
  workload: { id: string; name: string },
): Array<BatchItem> {
  const { config, identity } = plan;
  const { packageName, audience, actor, now } = input;
  return [
    // Aborts the batch when the installation is at its workload limit.
    db`UPDATE "workloads" SET "auth_version" = ${-1}
WHERE ${workloadCapacityExceeded(MAX_WORKLOADS)}`,
    db`INSERT INTO "workloads" ${db.insert({
      id: workload.id,
      name: workload.name,
      provider: config.provider,
      claimsJson: config.claimsJson,
      subjectOwnerId: identity.subjectOwnerId,
      subjectId: identity.subjectId,
      subjectOwnerLabel: config.subjectOwnerLabel,
      subjectLabel: config.subjectLabel,
      audience,
      origin: 'npm_trust',
      createdByTokenId: actor.tokenId,
      createdAt: now,
      updatedAt: now,
    })}`,
    db`INSERT INTO "audit_logs" ${db.insert(
      workloadAuditRow({ workload, actor, now }, 'workload.create', {
        workloadId: workload.id,
        name: workload.name,
        provider: config.provider,
        audience,
        subjectOwnerId: identity.subjectOwnerId,
        subjectId: identity.subjectId,
        subjectOwnerLabel: config.subjectOwnerLabel,
        subjectLabel: config.subjectLabel,
        claims: jsonValue(config.claims),
        origin: 'npm_trust',
        packageName,
      }),
    )}`,
  ];
}

/**
 * Builds the insert or upgrade statements for one package publish grant and its resulting response
 * object.
 */
function buildGrantWriteStatements(
  db: DatabaseClient,
  input: WriteTrustPlansInput,
  plan: TrustPlan,
  workload: { id: string; name: string },
): GrantWritePlan {
  const { config } = plan;
  const { packageName, actor, now } = input;
  const context = { packageName, workload, provider: config.provider, actor, now };
  const actions = config.actions;
  if (plan.grant === null) {
    const grantId = generatePrefixedId('wg');
    return {
      grantStatements: [
        grantCapacityGuard(db, workload.id, packageName, { workload: true, package: true }),
        db`INSERT INTO "npm_workload_grants" ${db.insert({
          id: grantId,
          workloadId: workload.id,
          packageName,
          organizationId: null,
          permission: 'publish',
          allowPublish: actions.allowPublish ? 1 : 0,
          allowStage: actions.allowStage ? 1 : 0,
          allowDistTag: actions.allowDistTag ? 1 : 0,
          grantedByTokenId: actor.tokenId,
          createdAt: now,
          updatedAt: now,
        })}`,
        db`INSERT INTO "audit_logs" ${db.insert(
          grantAuditRow({
            context,
            grantId,
            eventType: 'npm.workload_grant.create',
            actions,
            extra: {},
          }),
        )}`,
      ],
      createdConfig: {
        id: grantId,
        type: config.provider,
        claims: config.claims,
        permissions: config.permissions,
      },
    };
  }

  const grant = plan.grant;
  return {
    grantStatements: [
      grantCapacityGuard(db, workload.id, packageName, {
        workload: false,
        package: true,
        existingGrantId: grant.id,
      }),
      // Queued before the update so `previous` is read from the row it replaces.
      db`INSERT INTO "audit_logs" ("id", "event_type", "actor_type", "actor_user_id", "actor_token_id", "actor_token_kind", "actor_token_ref", "actor_label", "target_type", "target_id", "artifact_kind", "artifact_name", "artifact_reference", "ip_address", "user_agent", "payload_json", "created_at")
${grantUpdateAuditSelect(
  grantAuditRow({
    context,
    grantId: grant.id,
    eventType: 'npm.workload_grant.update',
    actions,
    extra: {},
  }),
  grant.id,
)}`,
      db`UPDATE "npm_workload_grants" SET "permission" = ${'publish'}, "allow_publish" = ${actions.allowPublish ? 1 : 0}, "allow_stage" = ${actions.allowStage ? 1 : 0}, "allow_dist_tag" = ${actions.allowDistTag ? 1 : 0}, "updated_at" = ${now}
WHERE "npm_workload_grants"."id" = ${grant.id}`,
      ...revokeWorkloadSessionsStatements(db, [workload.id], now),
    ],
    createdConfig: {
      id: grant.id,
      type: config.provider,
      claims: config.claims,
      permissions: config.permissions,
    },
  };
}

/**
 * Aborts when a reused workload or the grant decision read for it changed. A disabled workload only
 * needs its identity and enabled state checked.
 */
function trustSnapshotGuard(
  db: DatabaseClient,
  packageName: string,
  workload: ExistingWorkload,
  grant: ExistingGrant | null,
) {
  const sameWorkload = db`SELECT "workloads"."id"
FROM "workloads"
WHERE (("workloads"."id" = ${workload.id}) AND ("workloads"."name" = ${workload.name}) AND ("workloads"."enabled" = ${workload.enabled}) AND ("workloads"."auth_version" = ${workload.authVersion}) AND ("workloads"."provider" = ${workload.provider}) AND ("workloads"."claims_json" = ${workload.claimsJson}) AND ("workloads"."audience" = ${workload.audience}) AND ("workloads"."subject_owner_id" IS ${workload.subjectOwnerId}) AND ("workloads"."subject_id" IS ${workload.subjectId}))`;
  const onPackage = Sql.and(
    sql`"npm_workload_grants"."workload_id" = ${workload.id}`,
    sql`"npm_workload_grants"."package_name" = ${packageName}`,
  );
  const grantChanged =
    grant === null
      ? sql`EXISTS (SELECT 1 FROM "npm_workload_grants" WHERE ${onPackage})`
      : sql`NOT EXISTS (
        SELECT 1 FROM "npm_workload_grants"
        WHERE ${onPackage}
          AND "npm_workload_grants"."id" = ${grant.id}
          AND "npm_workload_grants"."permission" = ${grant.permission}
          AND "npm_workload_grants"."allow_publish" = ${grant.allowPublish}
          AND "npm_workload_grants"."allow_stage" = ${grant.allowStage}
          AND "npm_workload_grants"."allow_dist_tag" = ${grant.allowDistTag}
      )`;
  const violated =
    workload.enabled === 1
      ? sql`NOT EXISTS (${sameWorkload}) OR ${grantChanged}`
      : sql`NOT EXISTS (${sameWorkload})`;
  return db`INSERT INTO "npm_batch_guards" ("reason")
${sql`SELECT 'trust_snapshot' WHERE ${violated}`}`;
}
