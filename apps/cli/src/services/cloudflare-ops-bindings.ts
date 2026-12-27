import type { HttpClient } from 'effect/http';

import { Effect } from 'effect';

import type { AppliedMigrationRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from './auth.ts';
import type { WorkerSettingBinding } from './cloudflare-ops-schemas.ts';

import { CliOperatorError } from '../errors.ts';
import { secretGrants } from '../stack/workers/grants.ts';
import { cfRequestJson, cfRequestJsonIfExists } from './cloudflare-ops-http.ts';
import {
  D1QueryMigrationsResponseSchema,
  WorkerSettingsResponseSchema,
} from './cloudflare-ops-schemas.ts';

/**
 * Pattern validating a 64-character lowercase hexadecimal SHA-256 migration hash.
 */
const MIGRATION_HASH_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Result of validating one Worker's live Cloudflare bindings against recorded stage state.
 */
export interface WorkerBindingCheckResult {
  /**
   * Whether the Worker exists in Cloudflare.
   */
  readonly workerExists: boolean;

  /**
   * Whether the Worker's `DB` binding matches the recorded D1 database UUID.
   */
  readonly dbMatch: boolean;

  /**
   * Whether the Worker's `BUCKET` binding matches the recorded R2 bucket name.
   */
  readonly bucketMatch: boolean;

  /**
   * Human-readable binding mismatch or omission descriptions.
   */
  readonly issues: ReadonlyArray<string>;
}

/**
 * Fetches active bindings from Cloudflare's Worker script settings endpoint. Returns `undefined`
 * only when Cloudflare confirms that the Worker doesn't exist (HTTP 404).
 */
export const cfFetchWorkerSettings = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  scriptName: string,
): Effect.fn.Return<ReadonlyArray<WorkerSettingBinding> | undefined, CliOperatorError> {
  const decoded = yield* cfRequestJsonIfExists(client, {
    target,
    method: 'GET',
    path: `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/settings`,
    schema: WorkerSettingsResponseSchema,
    operation: `Worker settings lookup (${scriptName})`,
  });
  if (decoded === undefined) {
    return undefined;
  }

  if (!decoded.success || decoded.result === undefined) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare API did not return settings for Worker "${scriptName}".`,
    });
  }

  return decoded.result.bindings ?? [];
});

/**
 * Queries live applied migrations from D1's `__alchemy_migrations` table via the fixed read-only
 * query `SELECT name, hash FROM __alchemy_migrations ORDER BY id`.
 */
export const cfListAppliedMigrations = Effect.fnUntraced(function* (
  client: HttpClient.HttpClient,
  target: ResolvedCloudflareTarget,
  databaseId: string,
): Effect.fn.Return<ReadonlyArray<AppliedMigrationRecord>, CliOperatorError> {
  const decoded = yield* cfRequestJson(client, {
    target,
    method: 'POST',
    path: `/accounts/${encodeURIComponent(target.accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`,
    body: { sql: 'SELECT name, hash FROM __alchemy_migrations ORDER BY id' },
    schema: D1QueryMigrationsResponseSchema,
    operation: `D1 migration history lookup (${databaseId})`,
  });
  const firstResult = decoded.result?.[0];
  if (!decoded.success || firstResult === undefined || firstResult.success === false) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare D1 migration query failed for database "${databaseId}".`,
    });
  }

  const rows = firstResult.results;
  if (rows === undefined) {
    return yield* new CliOperatorError({
      reason: 'cloudflare_api_failed',
      message: `Cloudflare D1 migration query returned no results table for database "${databaseId}".`,
    });
  }

  const normalized: Array<AppliedMigrationRecord> = [];
  for (const row of rows) {
    const hash = row.hash.trim().toLowerCase();
    if (row.name.trim().length === 0 || !MIGRATION_HASH_PATTERN.test(hash)) {
      return yield* new CliOperatorError({
        reason: 'state_error',
        message: `Live D1 __alchemy_migrations table contains invalid row "${row.name}".`,
      });
    }

    normalized.push({ name: row.name, sha256: hash });
  }

  return normalized;
});

/**
 * Checks npm-only required bindings (`OIDC_REPLAY_HASH_SECRET`, `DOWNLOADS`).
 */
function checkNpmBindings(
  scriptName: string,
  byName: ReadonlyMap<string, WorkerSettingBinding>,
  downloadsDataset: string | undefined,
): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (!byName.has('OIDC_REPLAY_HASH_SECRET')) {
    issues.push(`Worker ${scriptName} (npm) missing binding OIDC_REPLAY_HASH_SECRET`);
  }

  const downloads = byName.get('DOWNLOADS');
  const datasetWrong = downloadsDataset !== undefined && downloads?.dataset !== downloadsDataset;
  if (downloads === undefined || downloads.type !== 'analytics_engine' || datasetWrong) {
    issues.push(
      `Worker ${scriptName} (npm) DOWNLOADS binding mismatch (expected ${downloadsDataset ?? 'analytics_engine'})`,
    );
  }

  return issues;
}

/**
 * Checks that every granted operator secret required by the deployment is present on the Worker.
 * The dashboard only receives `ANALYTICS_API_TOKEN` together with the analytics account ID, so a
 * stage recorded without that ID isn't expected to bind it there.
 */
function checkGrantedSecretBindings(params: {
  readonly role: 'npm' | 'docker' | 'web';
  readonly scriptName: string;
  readonly byName: ReadonlyMap<string, WorkerSettingBinding>;
  readonly requiredSecrets: ReadonlyArray<string> | undefined;
  readonly analyticsAccountConfigured: boolean;
}): ReadonlyArray<string> {
  const { role, scriptName, byName, requiredSecrets, analyticsAccountConfigured } = params;
  const issues: Array<string> = [];
  const grantedForRole = new Set<string>(secretGrants[role]);
  if (role === 'web' && !analyticsAccountConfigured) {
    grantedForRole.delete('ANALYTICS_API_TOKEN');
  }

  for (const secretName of requiredSecrets ?? []) {
    if (grantedForRole.has(secretName) && !byName.has(secretName)) {
      issues.push(`Worker ${scriptName} (${role}) missing required secret binding ${secretName}`);
    }
  }

  return issues;
}

/**
 * Match outcome for one critical Worker storage binding (`DB` or `BUCKET`).
 */
interface SingleBindingCheck {
  /**
   * Whether the Worker binding exists with the expected resource identity.
   */
  readonly matched: boolean;

  /**
   * Diagnostic detail when the binding is missing or mismatched.
   */
  readonly issue?: string | undefined;
}

/**
 * Checks the `DB` binding on one Worker against the expected D1 database UUID.
 */
function checkDbBinding(
  role: 'npm' | 'docker' | 'web',
  scriptName: string,
  byName: ReadonlyMap<string, WorkerSettingBinding>,
  databaseId: string,
): SingleBindingCheck {
  const binding = byName.get('DB');
  const actualId = binding?.id ?? binding?.database_id;
  if (binding !== undefined && binding.type === 'd1' && actualId === databaseId) {
    return { matched: true };
  }

  const found = binding ? `${binding.type}:${actualId ?? 'unset'}` : 'missing';
  return {
    matched: false,
    issue: `Worker ${scriptName} (${role}) DB binding mismatch (expected D1:${databaseId}, found ${found})`,
  };
}

/**
 * Checks the `BUCKET` binding on one Worker against the expected R2 bucket name.
 */
function checkBucketBinding(
  role: 'npm' | 'docker' | 'web',
  scriptName: string,
  byName: ReadonlyMap<string, WorkerSettingBinding>,
  bucketName: string,
): SingleBindingCheck {
  const binding = byName.get('BUCKET');
  if (binding !== undefined && binding.type === 'r2_bucket' && binding.bucket_name === bucketName) {
    return { matched: true };
  }

  const found = binding ? `${binding.type}:${binding.bucket_name ?? 'unset'}` : 'missing';
  return {
    matched: false,
    issue: `Worker ${scriptName} (${role}) BUCKET binding mismatch (expected R2:${bucketName}, found ${found})`,
  };
}

/**
 * Validates one Worker's live bindings against expected D1, R2, generated secret, dataset, and
 * granted operator secret bindings. A Worker that doesn't exist (`bindings: undefined`) is reported
 * as one issue; it says nothing about D1 or R2 themselves.
 */
export function verifyOneWorkerBindings(params: {
  readonly role: 'npm' | 'docker' | 'web';
  readonly scriptName: string;
  readonly bindings: ReadonlyArray<WorkerSettingBinding> | undefined;
  readonly databaseId: string;
  readonly bucketName: string;
  readonly downloadsDataset?: string | undefined;
  readonly requiredSecrets?: ReadonlyArray<string> | undefined;
  readonly analyticsAccountConfigured: boolean;
}): WorkerBindingCheckResult {
  if (params.bindings === undefined) {
    return {
      workerExists: false,
      dbMatch: true,
      bucketMatch: true,
      issues: [`Worker ${params.scriptName} (${params.role}) does not exist in Cloudflare`],
    };
  }

  const byName = new Map<string, WorkerSettingBinding>();
  for (const binding of params.bindings) {
    byName.set(binding.name, binding);
  }

  const dbCheck = checkDbBinding(params.role, params.scriptName, byName, params.databaseId);
  const bucketCheck = checkBucketBinding(params.role, params.scriptName, byName, params.bucketName);
  const issues: Array<string> = [];
  if (dbCheck.issue !== undefined) {
    issues.push(dbCheck.issue);
  }

  if (bucketCheck.issue !== undefined) {
    issues.push(bucketCheck.issue);
  }

  if (params.role === 'npm') {
    issues.push(...checkNpmBindings(params.scriptName, byName, params.downloadsDataset));
  }

  if (params.role === 'web' && !byName.has('SESSION_SECRET')) {
    issues.push(`Worker ${params.scriptName} (web) missing binding SESSION_SECRET`);
  }

  issues.push(
    ...checkGrantedSecretBindings({
      role: params.role,
      scriptName: params.scriptName,
      byName,
      requiredSecrets: params.requiredSecrets,
      analyticsAccountConfigured: params.analyticsAccountConfigured,
    }),
  );
  return {
    workerExists: true,
    dbMatch: dbCheck.matched,
    bucketMatch: bucketCheck.matched,
    issues,
  };
}
