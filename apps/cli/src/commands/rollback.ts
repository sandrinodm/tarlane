import { Effect } from 'effect';

import type { BackupRecord, DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { HealthProber } from '../services/prober.ts';
import type { LoadedRelease } from '../services/release.ts';

import { CliOperatorError } from '../errors.ts';
import { evaluateRollbackCompatibility } from '../policy/migrations.ts';
import { desiredSecretNames, validateDeploymentSettings } from '../policy/settings.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { LocalFileStore } from '../services/local-files.ts';
import { ReleaseLoader } from '../services/release.ts';
import { reviewAndConfirmPlan } from './plan-review.ts';
import { extractOptionalFeatureSecrets } from './secret-edits.ts';
import {
  collectOperatorSecrets,
  executeDoctorChecks,
  formatDoctorMarker,
  preflightExistingManagedStage,
  validateStageName,
} from './shared.ts';

/**
 * Options for the `tarlane rollback` command.
 */
export interface RollbackCommandOptions {
  /**
   * Target stage name (defaults to `prod`).
   */
  readonly stage: string;

  /**
   * Path to the recovery record (`backup` or `checkpoint` JSON) for the target release.
   */
  readonly recordPath: string;

  /**
   * Optional explicit Cloudflare account ID.
   */
  readonly account?: string | undefined;

  /**
   * Optional explicit Alchemy profile name.
   */
  readonly profile?: string | undefined;

  /**
   * Validate compatibility and preview plan without applying changes.
   */
  readonly dryRun?: boolean | undefined;

  /**
   * Confirm safe rollback without interactive yes/no prompt.
   */
  readonly yes?: boolean | undefined;

  /**
   * Disable interactive prompts.
   */
  readonly nonInteractive?: boolean | undefined;

  /**
   * Environment map for reading operator-supplied secrets (defaults to `process.env`).
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Result returned by `runRollback`.
 */
export interface RollbackCommandResult {
  /**
   * Release version rolled back from.
   */
  readonly fromVersion: string;

  /**
   * Release version rolled back to.
   */
  readonly toVersion: string;

  /**
   * Whether the rollback was applied.
   */
  readonly applied: boolean;

  /**
   * Whether post-rollback verification passed.
   */
  readonly healthy: boolean;

  /**
   * Persisted deployment record after rollback.
   */
  readonly record?: DeploymentRecord | undefined;

  /**
   * Pre-rollback checkpoint path captured prior to applying rollback.
   */
  readonly checkpointPath?: string | undefined;
}

/**
 * Validates that the recovery record matches account, stage, live storage/Worker bindings, live D1
 * migration history, and schema compatibility before any rollback plan runs.
 */
const preflightRollback = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly release: LoadedRelease;
  readonly recoveryRecord: BackupRecord;
}) {
  const engine = yield* DeploymentEngine;
  const { stage, target, release, recoveryRecord } = params;
  if (recoveryRecord.accountId.toLowerCase() !== target.accountId.toLowerCase()) {
    return yield* new CliOperatorError({
      reason: 'rollback_blocked',
      message:
        `Recovery record belongs to Cloudflare account "${recoveryRecord.accountId}", but the ` +
        `active target account is "${target.accountId}".`,
      guidance: 'Select the matching Cloudflare account/profile before retrying rollback.',
    });
  }

  if (recoveryRecord.stage !== stage) {
    return yield* new CliOperatorError({
      reason: 'rollback_blocked',
      message: `Recovery record belongs to stage "${recoveryRecord.stage}", not "${stage}".`,
      guidance: `Pass --stage ${recoveryRecord.stage} to target the matching stage.`,
    });
  }

  const inspected = yield* engine.inspectStage({ target, stage });
  if (inspected.kind !== 'installed') {
    return yield* new CliOperatorError({
      reason: 'rollback_blocked',
      message: `Cannot roll back stage "${stage}": current state is "${inspected.kind}".`,
      guidance: 'Rollback requires readable remote state. Inspect `tarlane status` first.',
    });
  }

  const current = inspected.record;
  if (
    current.resources.databaseId !== recoveryRecord.resources.databaseId ||
    current.resources.bucketName !== recoveryRecord.resources.bucketName ||
    current.resources.npmWorkerName !== recoveryRecord.resources.npmWorkerName ||
    current.resources.dockerWorkerName !== recoveryRecord.resources.dockerWorkerName ||
    current.resources.webWorkerName !== recoveryRecord.resources.webWorkerName
  ) {
    return yield* new CliOperatorError({
      reason: 'rollback_blocked',
      message:
        `Resource identity mismatch between recovery record (D1=${recoveryRecord.resources.databaseId}, R2=${recoveryRecord.resources.bucketName}) ` +
        `and current stage state (D1=${current.resources.databaseId}, R2=${current.resources.bucketName}).`,
    });
  }

  const { liveMigrations } = yield* preflightExistingManagedStage({
    stage,
    target,
    record: current,
    failureReason: 'rollback_blocked',
  });
  yield* evaluateRollbackCompatibility({
    currentReleaseVersion: current.releaseVersion,
    currentMigrations: liveMigrations,
    targetManifest: release.manifest,
    recordReleaseVersion: recoveryRecord.releaseVersion,
    recordMigrations: recoveryRecord.migrations,
  });

  return { current, stateFingerprint: inspected.stateFingerprint };
});

/**
 * Runs post-rollback health checks and returns the final `RollbackCommandResult`.
 */
const verifyRolledBackStage = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly fromVersion: string;
  readonly record: DeploymentRecord;
  readonly checkpointPath: string | undefined;
}) {
  const console = yield* OperatorConsole;
  const { checks, passed } = yield* executeDoctorChecks({
    target: params.target,
    record: params.record,
    justApplied: true,
  });
  for (const check of checks) {
    yield* console.writeOut(
      `  [verify:${formatDoctorMarker(check.status)}] ${check.label}: ${check.detail}`,
    );
  }

  if (!passed) {
    return yield* new CliOperatorError({
      reason: 'probe_failed',
      message: `Rollback to ${params.record.releaseVersion} was APPLIED to stage "${params.stage}", but post-rollback verification failed.`,
      guidance: `${params.checkpointPath ? `Pre-rollback checkpoint: ${params.checkpointPath}. ` : ''}Inspect \`tarlane doctor --stage ${params.stage}\` and Cloudflare Workers Logs.`,
    });
  }

  yield* console.writeOut(
    `Rolled back stage "${params.stage}" to ${params.record.releaseVersion} and verified healthy.`,
  );
  return {
    fromVersion: params.fromVersion,
    toVersion: params.record.releaseVersion,
    applied: true,
    healthy: true,
    record: params.record,
    checkpointPath: params.checkpointPath,
  } satisfies RollbackCommandResult;
});

/**
 * Executes `tarlane rollback`.
 */
export const runRollback = Effect.fn('Cli.runRollback')(function* (
  options: RollbackCommandOptions,
): Effect.fn.Return<
  RollbackCommandResult,
  CliOperatorError,
  | CloudflareAuth
  | CloudflareOps
  | DeploymentEngine
  | HealthProber
  | LocalFileStore
  | OperatorConsole
  | ReleaseLoader
> {
  const stage = yield* validateStageName(options.stage);
  const env = options.env ?? process.env;
  const console = yield* OperatorConsole;
  const releaseLoader = yield* ReleaseLoader;
  const auth = yield* CloudflareAuth;
  const engine = yield* DeploymentEngine;
  const files = yield* LocalFileStore;
  const interactive = !options.nonInteractive && (yield* console.isInteractive);

  const recoveryRecord = yield* files.readBackupRecord(options.recordPath);
  const release = yield* releaseLoader.loadRelease;
  const target = yield* auth.resolveTarget({
    requestedAccountId: options.account,
    profile: options.profile,
    interactive,
  });
  const { current, stateFingerprint } = yield* preflightRollback({
    stage,
    target,
    release,
    recoveryRecord,
  });
  yield* console.writeOut(
    `Tarlane Rollback — stage "${stage}" | account ${target.accountId} | ` +
      `${current.releaseVersion} -> ${release.manifest.releaseVersion}`,
  );
  yield* console.writeOut(
    '  Note: Rollback deploys compatible prior Workers while preserving D1 data, R2 blobs, and generated secrets. D1 is NEVER silently rewound.',
  );

  const optionalSecrets = extractOptionalFeatureSecrets(current.requiredSecrets);
  const { secrets } = yield* collectOperatorSecrets({
    previousRequiredSecrets: current.requiredSecrets,
    desiredRequiredSecrets: desiredSecretNames(current.settings, optionalSecrets),
    env,
    interactive,
  });
  const validated = yield* validateDeploymentSettings(stage, current.settings, secrets);
  let checkpointPath: string | undefined;
  const outcome = yield* engine.planAndApply({
    target,
    stage,
    release,
    settings: validated.snapshot,
    suppliedSecrets: secrets,
    reviewPlan: (plan) =>
      reviewAndConfirmPlan({
        plan,
        target,
        isExistingDeployment: true,
        expectedStateFingerprint: stateFingerprint,
        dryRun: Boolean(options.dryRun),
        yes: Boolean(options.yes),
        interactive,
        dryRunMessage: 'Rollback dry run complete: no changes were applied.',
        confirmMessage: `Apply rollback ${current.releaseVersion} -> ${release.manifest.releaseVersion} on stage "${stage}"?`,
        cancelMessage: 'Rollback cancelled by operator before apply.',
        checkpointRecord: current,
        formatCheckpointLine: ({ path, bookmark }) =>
          `Captured pre-rollback checkpoint ${path} (D1 bookmark=${bookmark})`,
        onCheckpointCaptured: (path) => {
          checkpointPath = path;
        },
      }),
  });
  if (!outcome.applied || outcome.record === undefined) {
    return {
      fromVersion: current.releaseVersion,
      toVersion: release.manifest.releaseVersion,
      applied: false,
      healthy: false,
      checkpointPath,
    };
  }

  return yield* verifyRolledBackStage({
    stage,
    target,
    fromVersion: current.releaseVersion,
    record: outcome.record,
    checkpointPath,
  });
});
