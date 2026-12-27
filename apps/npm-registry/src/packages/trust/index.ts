import type { TrustedPublisherPermission } from '@tarlane/trusted-publishing';

import { isWorkloadGuardViolation, npmWorkloadGrants, workloads } from '@tarlane/db';
import { Database, isUniqueConstraintViolation } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { isRevisionConflict } from '@tarlane/npm/registry';
import {
  MAX_WORKLOAD_CLAIMS_JSON_LENGTH,
  npmPermissionsFromGrantActions,
} from '@tarlane/trusted-publishing';
import { Effect } from 'effect';

import type { ManagementActor } from '../management/index.ts';
import type { ResolvedIdentity, TrustConfig, TrustPlan } from './helpers.ts';

import { revokeWorkloadSessionsStatements } from '../../oidc/workloads.ts';
import { RegistryConfig } from '../../runtime/config.ts';
import { RegistryError } from '../../runtime/errors.ts';
import { parseJsonValue } from '../../runtime/json.ts';
import { unixSeconds } from '../../runtime/time.ts';
import {
  assertCapacity,
  capacityFailure,
  findPackageGrant,
  findWorkloadByIdentity,
  grantActions,
  grantAuditRow,
  invalidConfig,
  isForeignKeyViolation,
  normalizeTrustConfig,
  requirePackage,
  resolveIdentity,
  sameActions,
  trustChanged,
  trustDisabled,
  trustExists,
  workloadAuditRow,
} from './helpers.ts';
import { writeTrustPlans } from './write.ts';

/**
 * Trusted publisher configuration in npm's `OidcConfigs` response shape.
 *
 * A trusted publisher is a workload with a direct publish grant on the package; `id` is the grant
 * id.
 */
export type TrustedPublisherConfig = {
  /**
   * Workload grant id, used by `npm trust revoke`. Grants migrated from trusted publishers keep
   * their `tp_…` or UUID id.
   */
  id: string;

  /**
   * Provider that issues the OIDC tokens.
   */
  type: string;

  /**
   * Provider-specific claim selectors.
   */
  claims: unknown;

  /**
   * Npm trusted publisher permissions granted to matching CI runs.
   */
  permissions: Array<TrustedPublisherPermission>;
};

/**
 * Most configurations one `npm trust` request may create.
 */
const MAX_CONFIGS_PER_REQUEST = 10;

/**
 * Workload origins that `npm trust revoke` deletes along with their last grant. Dashboard-created
 * workloads are kept.
 */
const AUTO_DELETED_ORIGINS = ['npm_trust', 'migration'] as const;

/**
 * Lists a package's trusted publishers, as `npm trust list` does: workloads with a direct publish
 * grant on the package (including temporarily disabled workloads, so owners can inspect and revoke
 * grants before re-enable). Organization grants are not listed, so `npm trust revoke` cannot remove
 * them.
 */
export const listTrustedPublishers = Effect.fn('listTrustedPublishers')(function* (
  packageName: string,
) {
  yield* requirePackage(packageName);
  const database = yield* Database;
  const rows = yield* database.query('trust.list', (db) =>
    Sql.rows(
      {
        id: npmWorkloadGrants.fields.id,
        provider: workloads.fields.provider,
        claimsJson: workloads.fields.claimsJson,
        allowPublish: npmWorkloadGrants.fields.allowPublish,
        allowStage: npmWorkloadGrants.fields.allowStage,
        allowDistTag: npmWorkloadGrants.fields.allowDistTag,
      },
      db`SELECT "npm_workload_grants"."id",
  "workloads"."provider",
  "workloads"."claims_json" AS "claimsJson",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag"
FROM "npm_workload_grants"
INNER JOIN "workloads" ON "workloads"."id" = "npm_workload_grants"."workload_id"
WHERE (("npm_workload_grants"."package_name" = ${packageName}) AND ("npm_workload_grants"."permission" = ${'publish'}))
ORDER BY "npm_workload_grants"."created_at" ASC, "npm_workload_grants"."id" ASC`,
    ),
  );
  return rows.map((row): TrustedPublisherConfig => ({
    id: row.id,
    type: row.provider,
    claims: parseJsonValue(row.claimsJson),
    permissions: npmPermissionsFromGrantActions(grantActions(row)),
  }));
});

/**
 * Validates and deduplicates the `OidcConfigsCreate` array passed to `configureTrustedPublishers`.
 */
const parseTrustConfigs = Effect.fnUntraced(function* (body: unknown) {
  if (!Array.isArray(body) || body.length === 0 || body.length > MAX_CONFIGS_PER_REQUEST) {
    return yield* invalidConfig(
      `expected an array of 1 to ${MAX_CONFIGS_PER_REQUEST} configurations`,
    );
  }

  const configs: Array<TrustConfig> = [];
  for (const input of body) {
    const config = normalizeTrustConfig(input);
    if (config === null) {
      return yield* invalidConfig('invalid trusted publisher configuration');
    }

    if (config.claimsJson.length > MAX_WORKLOAD_CLAIMS_JSON_LENGTH) {
      return yield* invalidConfig(
        `trusted publisher claims must be at most ${MAX_WORKLOAD_CLAIMS_JSON_LENGTH} characters`,
      );
    }

    if (
      configs.some(
        (other) => other.provider === config.provider && other.claimsJson === config.claimsJson,
      )
    ) {
      return yield* trustExists();
    }

    configs.push(config);
  }

  return configs;
});

/**
 * Resolves existing workloads, grants, and refusal state for one attempt of a trust create batch.
 */
const planTrustAttempt = Effect.fnUntraced(function* (options: {
  configs: ReadonlyArray<TrustConfig>;
  packageName: string;
  audience: string;
  identities: Map<TrustConfig, ResolvedIdentity>;
}) {
  const { configs, packageName, audience, identities } = options;
  const plans: Array<TrustPlan> = [];
  let refusal: RegistryError | undefined;
  for (const config of configs) {
    // Resolve the current immutable ids first and only reuse a workload pinned
    // to exactly those ids: a repository deleted and recreated under the same
    // name has new ids, and a workload pinned to the old ones can never match.
    const identity = identities.get(config) ?? (yield* resolveIdentity(config));
    identities.set(config, identity);
    const workload = yield* findWorkloadByIdentity(config, audience, identity);
    if (workload !== null && workload.enabled !== 1) {
      refusal = trustDisabled();
      plans.push({ config, workload, grant: null, identity });
      break;
    }

    const grant = workload === null ? null : yield* findPackageGrant(workload.id, packageName);
    if (
      grant !== null &&
      grant.permission === 'publish' &&
      sameActions(grantActions(grant), config.actions)
    ) {
      refusal = trustExists();
      plans.push({ config, workload, grant, identity });
      break;
    }

    plans.push({ config, workload, grant, identity });
  }

  if (refusal === undefined) {
    yield* assertCapacity(packageName, plans);
  }

  return { plans, refusal };
});

/**
 * Creates trusted publishers from npm's `OidcConfigsCreate` array. `authorize` runs before every
 * write, because the provider lookups that come first can take seconds, and returns the actor to
 * record.
 */
export const configureTrustedPublishers = Effect.fn('configureTrustedPublishers')(function* <E, R>(
  packageName: string,
  body: unknown,
  authorize: Effect.Effect<ManagementActor, E, R>,
) {
  const configs = yield* parseTrustConfigs(body);
  yield* requirePackage(packageName);
  const { oidcAudience: audience } = yield* RegistryConfig;
  if (audience === '') {
    return yield* invalidConfig('the registry has no OIDC audience configured');
  }

  // Provider ids are resolved once per configuration, before any write, and
  // kept for a re-plan after a lost race.
  const identities = new Map<TrustConfig, ResolvedIdentity>();
  for (let attempt = 1; ; attempt += 1) {
    const { plans, refusal } = yield* planTrustAttempt({
      configs,
      packageName,
      audience,
      identities,
    });
    const actor = yield* authorize;
    const now = yield* unixSeconds;
    const result = yield* writeTrustPlans({
      packageName,
      plans,
      audience,
      actor,
      now,
      confirmOnly: refusal !== undefined,
    }).pipe(
      Effect.catchIf(
        (error) =>
          attempt === 1 &&
          (isUniqueConstraintViolation(error) ||
            isWorkloadGuardViolation(error) ||
            isRevisionConflict(error) ||
            isForeignKeyViolation(error)),
        () => Effect.succeed(null),
      ),
      Effect.catchIf(isUniqueConstraintViolation, () => trustExists()),
      Effect.catchIf(isForeignKeyViolation, () => trustChanged()),
      Effect.catchIf(isRevisionConflict, () => trustChanged()),
      Effect.catchIf(isWorkloadGuardViolation, () => capacityFailure(plans)),
    );
    if (result !== null) {
      if (refusal !== undefined) {
        return yield* refusal;
      }

      return result;
    }
  }
});

/**
 * Revokes one trusted publisher, as `npm trust revoke` does: deletes the direct publish grant,
 * revokes the workload's live OIDC sessions, and removes an `npm_trust` or migrated workload left
 * without grants. Dashboard-created workloads are never removed here.
 */
export const revokeTrustedPublisher = Effect.fn('revokeTrustedPublisher')(function* (
  packageName: string,
  id: string,
  actor: ManagementActor,
) {
  const database = yield* Database;
  const row = yield* database.query('trust.find', (db) =>
    Sql.first(
      {
        id: npmWorkloadGrants.fields.id,
        permission: npmWorkloadGrants.fields.permission,
        allowPublish: npmWorkloadGrants.fields.allowPublish,
        allowStage: npmWorkloadGrants.fields.allowStage,
        allowDistTag: npmWorkloadGrants.fields.allowDistTag,
        workloadId: workloads.fields.id,
        workloadName: workloads.fields.name,
        provider: workloads.fields.provider,
        origin: workloads.fields.origin,
      },
      db`SELECT "npm_workload_grants"."id",
  "npm_workload_grants"."permission",
  "npm_workload_grants"."allow_publish" AS "allowPublish",
  "npm_workload_grants"."allow_stage" AS "allowStage",
  "npm_workload_grants"."allow_dist_tag" AS "allowDistTag",
  "workloads"."id" AS "workloadId",
  "workloads"."name" AS "workloadName",
  "workloads"."provider",
  "workloads"."origin"
FROM "npm_workload_grants"
INNER JOIN "workloads" ON "workloads"."id" = "npm_workload_grants"."workload_id"
WHERE (("npm_workload_grants"."id" = ${id}) AND ("npm_workload_grants"."package_name" = ${packageName}) AND ("npm_workload_grants"."permission" = ${'publish'})) LIMIT ${1}`,
    ),
  );
  if (row === undefined) {
    return yield* RegistryError.notFound('trusted publisher configuration not found');
  }

  const now = yield* unixSeconds;
  const workload = { id: row.workloadId, name: row.workloadName };
  const context = { packageName, workload, provider: row.provider, actor, now };
  yield* database.query('trust.revoke', (db) =>
    Sql.batch(db, [
      db`DELETE FROM "npm_workload_grants"
WHERE "npm_workload_grants"."id" = ${row.id}`,
      ...revokeWorkloadSessionsStatements(db, [row.workloadId], now),
      db`INSERT INTO "audit_logs" ${db.insert(
        grantAuditRow({
          context,
          grantId: row.id,
          eventType: 'npm.workload_grant.delete',
          actions: grantActions(row),
          extra: { reason: 'npm_trust_revoke' },
        }),
      )}`,
    ]),
  );

  if (!AUTO_DELETED_ORIGINS.some((origin) => origin === row.origin)) {
    return undefined;
  }

  const deleted = yield* database.query('trust.deleteOrphanWorkload', (db) =>
    Sql.rows(
      { id: workloads.fields.id },
      db`DELETE FROM "workloads"
WHERE (("workloads"."id" = ${row.workloadId}) AND ("workloads"."origin" IN ${Sql.list(AUTO_DELETED_ORIGINS)}) AND (NOT EXISTS (SELECT "npm_workload_grants"."id"
FROM "npm_workload_grants"
WHERE "npm_workload_grants"."workload_id" = ${row.workloadId})))
RETURNING "id"`,
    ),
  );
  if (deleted.length > 0) {
    yield* database.query(
      'trust.auditWorkloadDelete',
      (db) =>
        db`INSERT INTO "audit_logs" ${db.insert(
          workloadAuditRow(context, 'workload.delete', {
            workloadId: row.workloadId,
            name: row.workloadName,
            provider: row.provider,
            origin: row.origin,
            packageName,
            reason: 'last_grant_removed',
          }),
        )}`,
    );
  }

  return undefined;
});
