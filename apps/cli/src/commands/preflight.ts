import { Effect, Schema } from 'effect';

import type { OperatorErrorReason } from '../errors.ts';
import type { MigrationStateEvidence } from '../policy/migrations.ts';
import type {
  AppliedMigrationRecord,
  ConfigFileInput,
  DeploymentRecord,
  EffectiveSettings,
  ManifestMigration,
} from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';

import { CliOperatorError } from '../errors.ts';
import { findInterruptedMigrationProgress, migrationsEqual } from '../policy/migrations.ts';
import { StageNameSchema } from '../schemas.ts';
import { CloudflareOps } from '../services/cloudflare-ops.ts';
import { OperatorConsole } from '../services/console.ts';
import { DEFAULT_DOMAIN_STAGE } from '../stack/config/settings.ts';
import { migrationDriftGuidance, UNVERIFIED_DRIFT_GUIDANCE } from './stage-guidance.ts';

/**
 * Compares two optional case-insensitive target strings and fails if both are set and disagree.
 */
function assertNoCaseInsensitiveConflict(params: {
  readonly cliValue: string | undefined;
  readonly fileValue: string | undefined;
  readonly reason: OperatorErrorReason;
  readonly message: string;
  readonly guidance: string;
}): Effect.Effect<void, CliOperatorError> {
  if (
    params.cliValue !== undefined &&
    params.fileValue !== undefined &&
    params.cliValue.trim().toLowerCase() !== params.fileValue.trim().toLowerCase()
  ) {
    return Effect.fail(
      new CliOperatorError({
        reason: params.reason,
        message: params.message,
        guidance: params.guidance,
      }),
    );
  }

  return Effect.void;
}

/**
 * Compares two optional exact trimmed strings and fails if both are set and disagree.
 */
function assertNoExactConflict(params: {
  readonly cliValue: string | undefined;
  readonly fileValue: string | undefined;
  readonly reason: OperatorErrorReason;
  readonly message: string;
  readonly guidance: string;
}): Effect.Effect<void, CliOperatorError> {
  if (
    params.cliValue !== undefined &&
    params.fileValue !== undefined &&
    params.cliValue.trim() !== params.fileValue.trim()
  ) {
    return Effect.fail(
      new CliOperatorError({
        reason: params.reason,
        message: params.message,
        guidance: params.guidance,
      }),
    );
  }

  return Effect.void;
}

/**
 * Stage used when neither `--stage` nor the configuration file names one.
 */
const DEFAULT_STAGE = 'prod';

/**
 * Validates a stage name against `StageNameSchema`, rejecting invalid or ambiguous stage targets.
 */
export const validateStageName = Effect.fn('Cli.validateStageName')(function* (
  stage: string,
): Effect.fn.Return<string, CliOperatorError> {
  const normalized = stage.trim();
  const decoded = Schema.decodeOption(StageNameSchema)(normalized);
  if (decoded._tag === 'None') {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `Invalid stage name "${stage}".`,
      guidance:
        'Stage names must be 1-32 lowercase ASCII letters, digits, or hyphens starting with a letter or digit (for example "prod" or "staging").',
    });
  }

  return decoded.value;
});

/**
 * Combines the CLI target flags (`--stage`, `--account`, `--profile`) with the values declared in a
 * configuration file, and fails when both name a different target. Without either, the stage is
 * `prod`.
 */
export const resolveConfigTargetOverrides = Effect.fnUntraced(function* (params: {
  readonly cliStage?: string | undefined;
  readonly cliAccount?: string | undefined;
  readonly cliProfile?: string | undefined;
  readonly configInput?: ConfigFileInput | undefined;
}): Effect.fn.Return<
  {
    readonly stage: string;
    readonly requestedAccountId?: string | undefined;
    readonly requestedProfile?: string | undefined;
  },
  CliOperatorError
> {
  const { cliStage, cliAccount, cliProfile, configInput } = params;
  const stage = yield* validateStageName(cliStage ?? configInput?.stage ?? DEFAULT_STAGE);
  if (configInput === undefined) {
    return { stage, requestedAccountId: cliAccount, requestedProfile: cliProfile };
  }

  yield* assertNoExactConflict({
    cliValue: cliStage,
    fileValue: configInput.stage,
    reason: 'invalid_target',
    message: `Configuration file targets stage "${configInput.stage ?? ''}", but --stage is "${stage}".`,
    guidance: 'Pass matching --stage or update the configuration file before retrying.',
  });
  yield* assertNoCaseInsensitiveConflict({
    cliValue: cliAccount,
    fileValue: configInput.accountId,
    reason: 'account_mismatch',
    message: `CLI --account "${cliAccount ?? ''}" conflicts with configuration file accountId "${configInput.accountId ?? ''}".`,
    guidance: 'Pass one unambiguous Cloudflare account ID.',
  });
  yield* assertNoExactConflict({
    cliValue: cliProfile,
    fileValue: configInput.profile,
    reason: 'invalid_target',
    message: `CLI --profile "${cliProfile ?? ''}" conflicts with configuration file profile "${configInput.profile ?? ''}".`,
    guidance: 'Pass one unambiguous Alchemy profile name.',
  });

  return {
    stage,
    requestedAccountId: cliAccount ?? configInput.accountId,
    requestedProfile: cliProfile ?? configInput.profile,
  };
});

/**
 * Verifies that target-identifying fields inside effective settings (`cloudflareAccountId`,
 * `domainStage`) agree with the active deployment target account and stage.
 */
export const assertSettingsTargetConsistency = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly targetAccountId: string;
  readonly settings: EffectiveSettings;
}): Effect.fn.Return<void, CliOperatorError> {
  if (
    params.settings.cloudflareAccountId !== undefined &&
    params.settings.cloudflareAccountId.trim().toLowerCase() !==
      params.targetAccountId.trim().toLowerCase()
  ) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message:
        `Setting cloudflareAccountId "${params.settings.cloudflareAccountId}" does not match ` +
        `target Cloudflare account "${params.targetAccountId}".`,
      guidance: 'Update cloudflareAccountId or target the matching Cloudflare account.',
    });
  }

  const { webDomain, npmDomain, dockerDomain } = params.settings;
  const hasCustomDomain =
    webDomain !== undefined || npmDomain !== undefined || dockerDomain !== undefined;
  if (
    hasCustomDomain &&
    params.settings.domainStage === undefined &&
    params.stage !== DEFAULT_DOMAIN_STAGE
  ) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `Custom domains belong to stage "${DEFAULT_DOMAIN_STAGE}" unless "domainStage" names another stage, but the target stage is "${params.stage}".`,
      guidance:
        `If these domains are for this stage, set "domainStage" to "${params.stage}" in the config ` +
        'file (or pass `--domain-stage` to `configure`). Otherwise remove the custom domains.',
    });
  }

  if (params.settings.domainStage !== undefined && params.settings.domainStage !== params.stage) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `Setting domainStage "${params.settings.domainStage}" does not match target stage "${params.stage}".`,
      guidance: 'Use matching domainStage or omit custom domains for this stage.',
    });
  }

  return undefined;
});

/**
 * Formats one migration entry as `name:sha256Prefix` for drift diagnostics.
 */
function formatMigrationLabel(entry: AppliedMigrationRecord | undefined): string {
  if (entry === undefined) {
    return 'missing:none';
  }

  return `${entry.name}:${entry.sha256.slice(0, 12)}`;
}

/**
 * Verifies that the live D1 `__alchemy_migrations` table exactly matches the persisted deployment
 * record's migration sequence (failing closed on any missing, extra, reordered, or rewritten row).
 */
const assertLiveMigrationsMatchRecord = Effect.fnUntraced(function* (params: {
  readonly liveMigrations: ReadonlyArray<AppliedMigrationRecord>;
  readonly recordMigrations: ReadonlyArray<AppliedMigrationRecord>;
  readonly failureReason: OperatorErrorReason;
  readonly guidance: string;
}): Effect.fn.Return<void, CliOperatorError> {
  const { liveMigrations, recordMigrations, failureReason, guidance } = params;
  if (liveMigrations.length !== recordMigrations.length) {
    return yield* new CliOperatorError({
      reason: failureReason,
      message:
        `Live D1 __alchemy_migrations history (${liveMigrations.length} migration(s)) disagrees ` +
        `with persisted stage record (${recordMigrations.length} migration(s)).`,
      guidance,
    });
  }

  for (let index = 0; index < recordMigrations.length; index += 1) {
    const live = liveMigrations[index];
    const recorded = recordMigrations[index];
    if (!migrationsEqual(live, recorded)) {
      return yield* new CliOperatorError({
        reason: failureReason,
        message:
          `Live D1 migration #${index + 1} (${formatMigrationLabel(live)}) ` +
          `disagrees with persisted stage record (${formatMigrationLabel(recorded)}).`,
        guidance,
      });
    }
  }

  return undefined;
});

/**
 * Verifies the live D1 database, R2 bucket and Worker bindings of a stage against its deployment
 * record.
 */
export const verifyRecordedStorage = Effect.fnUntraced(function* (
  target: ResolvedCloudflareTarget,
  record: DeploymentRecord,
) {
  const cfOps = yield* CloudflareOps;
  return yield* cfOps.verifyLiveStorage({
    target,
    databaseId: record.resources.databaseId,
    bucketName: record.resources.bucketName,
    downloadsDataset: record.resources.downloadsDataset,
    workerNames: {
      npm: record.resources.npmWorkerName,
      docker: record.resources.dockerWorkerName,
      web: record.resources.webWorkerName,
    },
    requiredSecrets: record.requiredSecrets,
    analyticsAccountConfigured: record.settings.cloudflareAccountId !== undefined,
  });
});

/**
 * Inputs that let a forward command continue after a run that failed before its deployment record
 * was saved.
 */
interface MigrationRecoveryInputs {
  /**
   * Migration progress Alchemy persisted for the stage database.
   */
  readonly evidence: MigrationStateEvidence | undefined;

  /**
   * Ordered migrations of the packaged release.
   */
  readonly releaseMigrations: ReadonlyArray<ManifestMigration>;

  /**
   * Accepts Workers that don't exist, because the interrupted stage gets them created by this run.
   */
  readonly allowMissingWorkers: boolean;
}

/**
 * Prints the migrations an interrupted run already applied, so the operator can stop before the
 * plan is confirmed.
 */
const printRecoveredMigrations = Effect.fnUntraced(function* (
  stage: string,
  recovered: ReadonlyArray<AppliedMigrationRecord>,
) {
  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `Recovering interrupted upgrade of stage "${stage}": D1 already has ${recovered.length} ` +
      'migration(s) of this release that the deployment record does not list yet. Names, digests ' +
      "and order match the release and Alchemy's saved state for this database.",
  );
  for (const migration of recovered) {
    yield* console.writeOut(`    - ${migration.name} (already applied, will not run again)`);
  }

  yield* console.writeOut('  Continue only if no other deployment of this stage is still running.');
});

/**
 * Shared preflight safety gate for every command that mutates an existing managed stage: verifies
 * account/stage ownership, live D1/R2/Worker settings bindings, and live D1 migration history
 * against the persisted deployment record.
 *
 * Forward commands may pass `recovery` to accept migrations that a verified interrupted run of the
 * same release applied. Without it, or when verification fails, any difference is refused.
 */
export const preflightExistingManagedStage = Effect.fn('Cli.preflightExistingManagedStage')(
  function* (params: {
    readonly stage: string;
    readonly target: ResolvedCloudflareTarget;
    readonly record: DeploymentRecord;
    readonly failureReason: OperatorErrorReason;
    readonly recovery?: MigrationRecoveryInputs | undefined;
  }): Effect.fn.Return<
    { readonly liveMigrations: ReadonlyArray<AppliedMigrationRecord> },
    CliOperatorError,
    CloudflareOps | OperatorConsole
  > {
    const { stage, target, record, failureReason, recovery } = params;
    if (record.accountId.toLowerCase() !== target.accountId.toLowerCase()) {
      return yield* new CliOperatorError({
        reason: 'account_mismatch',
        message:
          `Persisted stage "${stage}" belongs to Cloudflare account "${record.accountId}", ` +
          `but active target account is "${target.accountId}".`,
        guidance: 'Select the matching Cloudflare account/profile before retrying.',
      });
    }

    if (record.stage !== stage) {
      return yield* new CliOperatorError({
        reason: 'invalid_target',
        message: `Persisted deployment record belongs to stage "${record.stage}", not "${stage}".`,
        guidance: 'Verify remote state and target the matching stage.',
      });
    }

    const cfOps = yield* CloudflareOps;
    const storage = yield* verifyRecordedStorage(target, record);
    const recreated = new Set(
      recovery?.allowMissingWorkers === true ? storage.missingWorkers : undefined,
    );
    const problems = storage.missingResources.filter((issue) => !recreated.has(issue));
    if (!storage.databaseExists || !storage.bucketExists || problems.length > 0) {
      return yield* new CliOperatorError({
        reason: failureReason,
        message:
          `Live storage or Worker binding verification failed for stage "${stage}": ` +
          `${problems.join('; ') || 'D1/R2 binding mismatch'}.`,
        guidance: 'Verify D1, R2, and Worker bindings in Cloudflare before applying any changes.',
      });
    }

    for (const issue of recreated) {
      yield* (yield* OperatorConsole).writeOut(`${issue}; this run creates it again.`);
    }

    const liveMigrations = yield* cfOps.listAppliedMigrations({
      target,
      databaseId: record.resources.databaseId,
    });
    const recovered =
      recovery === undefined
        ? undefined
        : findInterruptedMigrationProgress({ record, liveMigrations, ...recovery });
    if (recovered !== undefined) {
      yield* printRecoveredMigrations(stage, recovered);
      return { liveMigrations };
    }

    yield* assertLiveMigrationsMatchRecord({
      liveMigrations,
      recordMigrations: record.migrations,
      failureReason,
      guidance: recovery === undefined ? migrationDriftGuidance(stage) : UNVERIFIED_DRIFT_GUIDANCE,
    });

    return { liveMigrations };
  },
);
