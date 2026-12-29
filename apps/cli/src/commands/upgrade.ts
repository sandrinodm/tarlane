import { Effect } from 'effect';

import type { MigrationStateEvidence, MigrationUpgradeRisk } from '../policy/migrations.ts';
import type { DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { LocalFileStore } from '../services/local-files.ts';
import type { HealthProber } from '../services/prober.ts';
import type { LoadedRelease } from '../services/release.ts';

import { CliOperatorError } from '../errors.ts';
import { onlyLoginProviderPending } from '../policy/doctor.ts';
import { analyzeMigrationUpgrade, evaluateUpgradeEligibility } from '../policy/migrations.ts';
import { desiredSecretNames, validateDeploymentSettings } from '../policy/settings.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { ReleaseLoader } from '../services/release.ts';
import { reviewAndConfirmPlan } from './plan-review.ts';
import { extractOptionalFeatureSecrets } from './secret-edits.ts';
import {
  collectOperatorSecrets,
  executeDoctorChecks,
  formatDoctorMarker,
  preflightExistingManagedStage,
  printLoginSetupSteps,
  validateStageName,
} from './shared.ts';
import { incompleteStageGuidance } from './stage-guidance.ts';
import { inspectStageForChange } from './state-store-setup.ts';

/**
 * Options for the `tarlane upgrade` command.
 */
export interface UpgradeCommandOptions {
  /**
   * Target stage name (defaults to `prod`).
   */
  readonly stage: string;

  /**
   * Optional explicit Cloudflare account ID.
   */
  readonly account?: string | undefined;

  /**
   * Optional explicit Alchemy profile name.
   */
  readonly profile?: string | undefined;

  /**
   * Compare installed and packaged releases without applying changes or writing checkpoints.
   */
  readonly dryRun?: boolean | undefined;

  /**
   * Explicit operator acknowledgement for breaking migrations unsafe for older Worker code.
   */
  readonly acknowledgeMaintenance?: boolean | undefined;

  /**
   * Confirm safe upgrade execution without an interactive yes/no prompt.
   */
  readonly yes?: boolean | undefined;

  /**
   * Disable interactive prompts.
   */
  readonly nonInteractive?: boolean | undefined;

  /**
   * Optional explicit path for the pre-upgrade checkpoint file.
   */
  readonly checkpointOut?: string | undefined;

  /**
   * Environment map for reading operator-supplied secrets (defaults to `process.env`).
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Independent stage-by-stage execution report returned by `runUpgrade`.
 */
export interface UpgradeCommandResult {
  /**
   * Previously installed release version.
   */
  readonly fromVersion: string;

  /**
   * Target packaged release version.
   */
  readonly toVersion: string;

  /**
   * Ordered pending migration filenames.
   */
  readonly pendingMigrations: ReadonlyArray<string>;

  /**
   * Computed schema migration risk classification.
   */
  readonly risk: MigrationUpgradeRisk;

  /**
   * Path of the pre-upgrade checkpoint captured prior to applying changes.
   */
  readonly checkpointPath?: string | undefined;

  /**
   * Whether Cloudflare resources and migrations were applied.
   */
  readonly applied: boolean;

  /**
   * Whether post-upgrade health checks passed (distinct from `applied`). `false` after a successful
   * apply means only the dashboard login provider still has to be set up.
   */
  readonly healthy: boolean;

  /**
   * Updated deployment record when applied.
   */
  readonly record?: DeploymentRecord | undefined;
}

/**
 * Extracts an upgradeable deployment record from remote stage inspection, supporting safe
 * same-version recovery after an interrupted deployment.
 */
const assertUpgradeableStage = Effect.fnUntraced(function* (
  stage: string,
  accountId: string,
  inspected: StageInspectionResult,
) {
  if (inspected.kind === 'not_installed') {
    return yield* new CliOperatorError({
      reason: 'state_not_found',
      message: `No existing Tarlane deployment found for stage "${stage}" in account ${accountId}.`,
      guidance: `\`tarlane upgrade\` requires an existing deployment. Run \`tarlane deploy --stage ${stage}\`.`,
    });
  }

  if (inspected.kind === 'unsupported_manifest') {
    return yield* new CliOperatorError({
      reason: 'state_unsupported_manifest',
      message: `Stage "${stage}" uses unsupported deployment manifest schema ${inspected.schemaVersion}.`,
    });
  }

  if (inspected.kind === 'unknown_release') {
    return yield* new CliOperatorError({
      reason: 'state_unknown_release',
      message: `Stage "${stage}" has unrecognized release version "${inspected.releaseVersion}".`,
    });
  }

  const existingRecord =
    inspected.kind === 'installed' ? inspected.record : inspected.partialRecord;
  if (existingRecord === undefined) {
    return yield* new CliOperatorError({
      reason: 'state_incomplete',
      message: `Stage "${stage}" is incomplete without a readable deployment metadata record.`,
      guidance:
        inspected.kind === 'incomplete' ? incompleteStageGuidance(stage, inspected) : undefined,
    });
  }

  return {
    existingRecord,
    stateFingerprint: inspected.stateFingerprint,
    migrationEvidence: inspected.migrationEvidence,
  };
});

/**
 * Verifies post-upgrade health independently after apply succeeds, preserving checkpoint context on
 * failure so applied and healthy states stay distinct. A stage whose only open check is the login
 * provider was onboarding before the upgrade too, so it's reported as applied but not ready, as
 * `deploy` does.
 */
const verifyPostUpgradeHealth = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly fromVersion: string;
  readonly record: DeploymentRecord;
  readonly pendingMigrations: ReadonlyArray<string>;
  readonly risk: MigrationUpgradeRisk;
  readonly checkpointPath: string | undefined;
}): Effect.fn.Return<
  UpgradeCommandResult,
  CliOperatorError,
  CloudflareOps | HealthProber | OperatorConsole
> {
  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `[2/3 apply] Applied release ${params.record.releaseVersion} and ` +
      `${params.pendingMigrations.length} pending migration(s) to stage "${params.stage}".`,
  );

  const { checks, passed } = yield* executeDoctorChecks({
    target: params.target,
    record: params.record,
    justApplied: true,
  });
  for (const check of checks) {
    yield* console.writeOut(
      `  [3/3 verify:${formatDoctorMarker(check.status)}] ${check.label}: ${check.detail}`,
    );
  }

  const awaitingLogin = !passed && onlyLoginProviderPending(checks);
  if (!passed && !awaitingLogin) {
    return yield* new CliOperatorError({
      reason: 'probe_failed',
      message:
        `Upgrade to ${params.record.releaseVersion} was APPLIED to stage "${params.stage}", ` +
        'but post-upgrade verification FAILED (stage is applied, NOT verified healthy).',
      guidance:
        `Pre-upgrade recovery checkpoint preserved at: ${params.checkpointPath ?? 'unavailable'}. ` +
        'Do NOT run automatic destructive restore. Inspect `tarlane doctor` and Cloudflare Workers Logs; prefer repairing forward.',
    });
  }

  if (awaitingLogin) {
    yield* console.writeOut(
      `[3/3 verify] Stage "${params.stage}" upgraded to ${params.record.releaseVersion}, but dashboard login is NOT YET READY.`,
    );
    yield* printLoginSetupSteps(params.record);
  } else {
    yield* console.writeOut(
      `[3/3 verify] Stage "${params.stage}" upgraded to ${params.record.releaseVersion} and verified healthy.`,
    );
  }

  return {
    fromVersion: params.fromVersion,
    toVersion: params.record.releaseVersion,
    pendingMigrations: params.pendingMigrations,
    risk: params.risk,
    checkpointPath: params.checkpointPath,
    applied: true,
    healthy: !awaitingLogin,
    record: params.record,
  };
});

/**
 * Preflights version eligibility, migrations, live storage, and maintenance acknowledgement.
 */
const preflightUpgrade = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly release: LoadedRelease;
  readonly existingRecord: DeploymentRecord;
  readonly migrationEvidence: MigrationStateEvidence | undefined;
  readonly interrupted: boolean;
  readonly dryRun: boolean;
  readonly acknowledgeMaintenance: boolean;
}) {
  const console = yield* OperatorConsole;
  const { liveMigrations } = yield* preflightExistingManagedStage({
    stage: params.stage,
    target: params.target,
    record: params.existingRecord,
    failureReason: 'safety_blocked',
    recovery: {
      evidence: params.migrationEvidence,
      releaseMigrations: params.release.manifest.migrations,
      allowMissingWorkers: params.interrupted,
    },
  });
  const eligibility = yield* evaluateUpgradeEligibility(
    params.existingRecord.releaseVersion,
    params.release.manifest,
  );
  const migrationAnalysis = yield* analyzeMigrationUpgrade(
    liveMigrations,
    params.release.manifest.migrations,
  );

  yield* console.writeOut(
    `Tarlane Upgrade — stage "${params.stage}" | account ${params.target.accountId} | ` +
      `${params.existingRecord.releaseVersion} -> ${params.release.manifest.releaseVersion} (${eligibility.transition})`,
  );
  yield* console.writeOut(
    `  Migrations: ${migrationAnalysis.applied.length} applied, ${migrationAnalysis.pending.length} pending | risk=${migrationAnalysis.risk}`,
  );
  for (const pending of migrationAnalysis.pending) {
    yield* console.writeOut(
      `    - ${pending.name} [${pending.breakingForOlderCode ? 'BREAKING' : 'additive'}]: ${pending.summary}`,
    );
  }

  if (migrationAnalysis.maintenanceNotice !== undefined) {
    yield* console.writeOut(`  MAINTENANCE REQUIRED: ${migrationAnalysis.maintenanceNotice}`);
  }

  if (
    !params.dryRun &&
    migrationAnalysis.risk === 'breaking_maintenance_required' &&
    !params.acknowledgeMaintenance
  ) {
    return yield* new CliOperatorError({
      reason: 'upgrade_blocked',
      message:
        `Blocked upgrade to ${params.release.manifest.releaseVersion}: breaking migration(s) ` +
        `(${migrationAnalysis.breakingPending.map((m) => m.name).join(', ')}) are unsafe for live traffic running older Worker code.`,
      guidance:
        `Schedule a maintenance window, pause write traffic, run \`tarlane backup --stage ${params.stage} --export-d1 --inventory-r2\`, ` +
        'and re-run with `--acknowledge-maintenance`. --yes alone does not override breaking schema maintenance.',
    });
  }

  return migrationAnalysis;
});

/**
 * Executes `tarlane upgrade`.
 */
export const runUpgrade = Effect.fn('Cli.runUpgrade')(function* (
  options: UpgradeCommandOptions,
): Effect.fn.Return<
  UpgradeCommandResult,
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
  const interactive = !options.nonInteractive && (yield* console.isInteractive);

  const release = yield* releaseLoader.loadRelease;
  const target = yield* auth.resolveTarget({
    requestedAccountId: options.account,
    profile: options.profile,
    interactive,
  });
  const inspected = yield* inspectStageForChange({ ...options, target, stage, interactive });
  const { existingRecord, stateFingerprint, migrationEvidence } = yield* assertUpgradeableStage(
    stage,
    target.accountId,
    inspected,
  );
  const migrationAnalysis = yield* preflightUpgrade({
    stage,
    target,
    release,
    existingRecord,
    migrationEvidence,
    interrupted: inspected.kind === 'incomplete',
    dryRun: Boolean(options.dryRun),
    acknowledgeMaintenance: Boolean(options.acknowledgeMaintenance),
  });

  const optionalSecrets = extractOptionalFeatureSecrets(existingRecord.requiredSecrets);
  const { secrets } = yield* collectOperatorSecrets({
    previousRequiredSecrets: existingRecord.requiredSecrets,
    desiredRequiredSecrets: desiredSecretNames(existingRecord.settings, optionalSecrets),
    env,
    interactive,
  });
  const validated = yield* validateDeploymentSettings(stage, existingRecord.settings, secrets);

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
        dryRunMessage: 'Upgrade dry run complete: no changes were applied.',
        confirmMessage: `Proceed with upgrade ${existingRecord.releaseVersion} -> ${release.manifest.releaseVersion} on stage "${stage}"?`,
        cancelMessage: 'Upgrade cancelled by operator before checkpoint/apply.',
        checkpointRecord: existingRecord,
        checkpointOutPath: options.checkpointOut,
        formatCheckpointLine: ({ path, bookmark }) =>
          `[1/3 checkpoint] Saved pre-upgrade checkpoint ${path} (D1 bookmark=${bookmark})`,
        onCheckpointCaptured: (path) => {
          checkpointPath = path;
        },
      }),
  });

  const pendingNames = migrationAnalysis.pending.map((m) => m.name);
  if (!outcome.applied || outcome.record === undefined) {
    return {
      fromVersion: existingRecord.releaseVersion,
      toVersion: release.manifest.releaseVersion,
      pendingMigrations: pendingNames,
      risk: migrationAnalysis.risk,
      checkpointPath,
      applied: false,
      healthy: false,
    };
  }

  return yield* verifyPostUpgradeHealth({
    stage,
    target,
    fromVersion: existingRecord.releaseVersion,
    record: outcome.record,
    pendingMigrations: pendingNames,
    risk: migrationAnalysis.risk,
    checkpointPath,
  });
});
