import { Effect } from 'effect';

import type { ConfigFileInput, DeploymentRecord, EffectiveSettings } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { LocalFileStore } from '../services/local-files.ts';
import type { HealthProber } from '../services/prober.ts';

import { CliOperatorError } from '../errors.ts';
import { npxCommand } from '../policy/cli-command.ts';
import {
  desiredSecretNames,
  diffEffectiveSettings,
  mergeEffectiveSettings,
  validateDeploymentSettings,
} from '../policy/settings.ts';
import { DEFAULT_EFFECTIVE_SETTINGS } from '../schemas.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { ReleaseLoader } from '../services/release.ts';
import {
  assertDeployableStageState,
  collectDeployOptionalSecrets,
  loadDeployConfigInput,
  preflightExistingDeploy,
  printDeployGuidance,
  printFreshBootstrapDryRunPreview,
  validateFreshDeployInputs,
} from './deploy-helpers.ts';
import { runInteractiveDeployWizard } from './deploy-wizard.ts';
import { reviewAndConfirmPlan } from './plan-review.ts';
import { collectDisabledSecrets } from './secret-edits.ts';
import { assertPendingOnboardingPrivate, printSettingsChanges } from './settings-review.ts';
import {
  assertSettingsTargetConsistency,
  collectOperatorSecrets,
  executeDoctorChecks,
  formatDoctorMarker,
  printLoginSetupSteps,
} from './shared.ts';
import { ensureStateStoreBootstrapped, inspectStageForChange } from './state-store-setup.ts';

/**
 * Options for the `tarlane deploy` command.
 */
export interface DeployCommandOptions {
  /**
   * Target stage name (defaults to `stage` in the config file, then `prod`).
   */
  readonly stage?: string | undefined;

  /**
   * Optional explicit Cloudflare account ID.
   */
  readonly account?: string | undefined;

  /**
   * Optional explicit Alchemy profile name.
   */
  readonly profile?: string | undefined;

  /**
   * Optional path to a validated non-secret JSON configuration file.
   */
  readonly configFile?: string | undefined;

  /**
   * Disable all interactive prompts; fail before any persistent operation if input is incomplete.
   */
  readonly nonInteractive?: boolean | undefined;

  /**
   * Confirm safe deployment actions without an interactive yes/no prompt.
   */
  readonly yes?: boolean | undefined;

  /**
   * Preview the deployment plan without writing any cloud resources or checkpoints.
   */
  readonly dryRun?: boolean | undefined;

  /**
   * Resume a pending `workers.dev` onboarding or interrupted deployment.
   */
  readonly resume?: boolean | undefined;

  /**
   * Explicit acknowledgement for breaking migrations when redeploying an existing stage.
   */
  readonly acknowledgeMaintenance?: boolean | undefined;

  /**
   * Environment variables map used to read operator-supplied secrets (defaults to `process.env`).
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Result returned by `runDeploy`.
 */
export interface DeployCommandResult {
  /**
   * Whether changes were applied to Cloudflare.
   */
  readonly applied: boolean;

  /**
   * Whether the deployed installation is ready for sign-in and passed all required probes.
   */
  readonly ready: boolean;

  /**
   * Persisted deployment record when applied.
   */
  readonly record?: DeploymentRecord | undefined;

  /**
   * Optional pre-change checkpoint path captured before updating an existing deployment.
   */
  readonly checkpointPath?: string | undefined;
}

/**
 * Resolves desired non-secret settings from config file, interactive wizard, existing stage, or
 * non-interactive environment inputs.
 */
const resolveDeploySettings = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly configInput: ConfigFileInput | undefined;
  readonly existingRecord: DeploymentRecord | undefined;
  readonly interactive: boolean;
  readonly resume: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Effect.fn.Return<EffectiveSettings, CliOperatorError, OperatorConsole> {
  const baseSettings = params.existingRecord?.settings ?? DEFAULT_EFFECTIVE_SETTINGS;
  if (params.configInput !== undefined) {
    return mergeEffectiveSettings(baseSettings, params.configInput);
  }

  if (params.interactive) {
    return yield* runInteractiveDeployWizard({
      stage: params.stage,
      baseSettings,
      isResume: params.resume && params.existingRecord !== undefined,
      existingWebUrl: params.existingRecord?.urls.web,
    });
  }

  if (params.existingRecord !== undefined) {
    return baseSettings;
  }

  const envAdmin = params.env.TARLANE_ADMIN_EMAIL?.trim();
  if (!envAdmin) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message:
        'Incomplete non-interactive deploy inputs: provide --config <file.json> (or run interactively).',
      guidance:
        'Create a non-secret config JSON file, export required secrets in the environment, and re-run with --config <file> --non-interactive --yes.',
    });
  }

  return mergeEffectiveSettings(baseSettings, { adminEmail: envAdmin });
});

/**
 * Prints deployed URLs, handles two-step `workers.dev` callback guidance, or verifies probes.
 */
const finalizeDeployedStage = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly deployed: DeploymentRecord;
  readonly checkpointPath: string | undefined;
}): Effect.fn.Return<
  DeployCommandResult,
  CliOperatorError,
  CloudflareOps | HealthProber | OperatorConsole
> {
  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `Deployed Tarlane ${params.deployed.releaseVersion} to stage "${params.deployed.stage}".`,
  );
  yield* console.writeOut(`  Dashboard:       ${params.deployed.urls.web}`);
  yield* console.writeOut(`  npm Registry:    ${params.deployed.urls.npmRegistry}`);
  yield* console.writeOut(`  Docker Registry: ${params.deployed.urls.dockerRegistry}`);

  if (params.deployed.enabledProviders.length === 0) {
    const { registryRequireAuth, dockerRequireAuth } = params.deployed.settings;
    yield* console.writeOut(
      `Provisioning step 1 complete (npm registry ${registryRequireAuth ? 'private' : 'public'}, ` +
        `Docker registry ${dockerRequireAuth ? 'private' : 'public'}), but dashboard login is NOT YET READY.`,
    );
    yield* printLoginSetupSteps(params.deployed);
    return {
      applied: true,
      ready: false,
      record: params.deployed,
      checkpointPath: params.checkpointPath,
    };
  }

  const { checks, passed } = yield* executeDoctorChecks({
    target: params.target,
    record: params.deployed,
    justApplied: true,
  });
  for (const check of checks) {
    yield* console.writeOut(
      `  [verify:${formatDoctorMarker(check.status)}] ${check.label}: ${check.detail}`,
    );
  }

  if (!passed) {
    const doctor = npxCommand(params.deployed.releaseVersion, `doctor --stage ${params.stage}`);
    return yield* new CliOperatorError({
      reason: 'probe_failed',
      message: `Tarlane ${params.deployed.releaseVersion} was APPLIED to stage "${params.stage}", but post-deploy verification failed.`,
      guidance: `${params.checkpointPath ? `Pre-change checkpoint: ${params.checkpointPath}. ` : ''}Run \`${doctor}\`.`,
    });
  }

  yield* console.writeOut(`Stage "${params.stage}" is deployed and verified.`);
  return {
    applied: true,
    ready: true,
    record: params.deployed,
    checkpointPath: params.checkpointPath,
  };
});

/**
 * Collects, merges, and validates settings and required operator secrets for `tarlane deploy`. For
 * an existing stage it also prints what changes, including hostname impacts.
 */
const prepareValidatedDeploy = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly configInput: ConfigFileInput | undefined;
  readonly existingRecord: DeploymentRecord | undefined;
  readonly interactive: boolean;
  readonly resume: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  const desiredSettings = yield* resolveDeploySettings({
    stage: params.stage,
    configInput: params.configInput,
    existingRecord: params.existingRecord,
    interactive: params.interactive,
    resume: params.resume,
    env: params.env,
  });
  yield* assertSettingsTargetConsistency({
    stage: params.stage,
    targetAccountId: params.target.accountId,
    settings: desiredSettings,
  });
  const optionalSecrets = collectDeployOptionalSecrets(params.existingRecord, params.configInput);
  const { secrets } = yield* collectOperatorSecrets({
    previousRequiredSecrets: params.existingRecord?.requiredSecrets ?? [],
    desiredRequiredSecrets: desiredSecretNames(desiredSettings, optionalSecrets),
    explicitlyDisabledSecrets: collectDisabledSecrets(params.configInput),
    env: params.env,
    interactive: params.interactive,
  });
  const validated = yield* validateDeploymentSettings(params.stage, desiredSettings, secrets);
  if (params.existingRecord === undefined) {
    yield* validateFreshDeployInputs({
      settings: validated.snapshot,
      enabledProviders: validated.enabledProviders,
    });
    return { secrets, validated };
  }

  yield* assertPendingOnboardingPrivate({
    before: params.existingRecord.settings,
    after: validated.snapshot,
    enabledProviders: validated.enabledProviders,
  });
  yield* printSettingsChanges({
    diff: diffEffectiveSettings(params.existingRecord.settings, validated.snapshot),
    previousRequiredSecrets: params.existingRecord.requiredSecrets,
    requiredSecrets: validated.requiredSecrets,
  });
  return { secrets, validated };
});

/**
 * Executes `tarlane deploy`.
 */
export const runDeploy = Effect.fn('Cli.runDeploy')(function* (
  options: DeployCommandOptions,
): Effect.fn.Return<
  DeployCommandResult,
  CliOperatorError,
  | CloudflareAuth
  | CloudflareOps
  | DeploymentEngine
  | HealthProber
  | LocalFileStore
  | OperatorConsole
  | ReleaseLoader
> {
  const env = options.env ?? process.env;
  const console = yield* OperatorConsole;
  const releaseLoader = yield* ReleaseLoader;
  const auth = yield* CloudflareAuth;
  const interactive = !options.nonInteractive && (yield* console.isInteractive);

  const { configInput, stage, requestedAccountId, requestedProfile } = yield* loadDeployConfigInput(
    {
      configFile: options.configFile,
      cliStage: options.stage,
      cliAccount: options.account,
      cliProfile: options.profile,
    },
  );
  const release = yield* releaseLoader.loadRelease;
  const target = yield* auth.resolveTarget({
    requestedAccountId,
    profile: requestedProfile,
    interactive,
  });
  yield* console.writeOut(
    `Tarlane Deploy — release ${release.manifest.releaseVersion} | stage "${stage}" | account ${target.accountId}`,
  );

  const inspected = yield* inspectStageForChange({ ...options, target, stage, interactive });
  const { existingRecord, isExisting, expectedFingerprint, migrationEvidence } =
    yield* assertDeployableStageState(stage, inspected, Boolean(options.resume));
  if (existingRecord !== undefined) {
    yield* preflightExistingDeploy({
      stage,
      target,
      release,
      existingRecord,
      migrationEvidence,
      resume: Boolean(options.resume),
      interrupted: inspected.kind === 'incomplete',
      acknowledgeMaintenance: Boolean(options.acknowledgeMaintenance),
    });
  }

  const { secrets, validated } = yield* prepareValidatedDeploy({
    stage,
    target,
    configInput,
    existingRecord,
    interactive,
    resume: Boolean(options.resume),
    env,
  });
  yield* printDeployGuidance(validated.warnings, validated.snapshot.webDomain);
  if (options.dryRun && !inspected.stateStoreExists) {
    yield* printFreshBootstrapDryRunPreview({
      stage,
      target,
      releaseVersion: release.manifest.releaseVersion,
      settings: validated.snapshot,
      enabledProviders: validated.enabledProviders,
      requiredSecrets: validated.requiredSecrets,
    });
    return { applied: false, ready: false };
  }

  yield* ensureStateStoreBootstrapped({
    target,
    stateStoreExists: inspected.stateStoreExists,
    dryRun: Boolean(options.dryRun),
    yes: Boolean(options.yes),
    interactive,
  });
  return yield* executeDeployPlanAndFinalize({
    stage,
    target,
    release,
    snapshot: validated.snapshot,
    secrets,
    isExisting,
    expectedFingerprint,
    existingRecord,
    dryRun: Boolean(options.dryRun),
    yes: Boolean(options.yes),
    interactive,
  });
});

/**
 * Runs `planAndApply` with review/checkpointing and finalizes post-deploy verification.
 */
const executeDeployPlanAndFinalize = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly release: Parameters<DeploymentEngine['Service']['planAndApply']>[0]['release'];
  readonly snapshot: EffectiveSettings;
  readonly secrets: Parameters<DeploymentEngine['Service']['planAndApply']>[0]['suppliedSecrets'];
  readonly isExisting: boolean;
  readonly expectedFingerprint: string;
  readonly existingRecord: DeploymentRecord | undefined;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly interactive: boolean;
}) {
  const engine = yield* DeploymentEngine;
  let checkpointPath: string | undefined;
  const outcome = yield* engine.planAndApply({
    target: params.target,
    stage: params.stage,
    release: params.release,
    settings: params.snapshot,
    suppliedSecrets: params.secrets,
    reviewPlan: (plan) =>
      reviewAndConfirmPlan({
        plan,
        target: params.target,
        isExistingDeployment: params.isExisting,
        expectedStateFingerprint: params.expectedFingerprint,
        dryRun: params.dryRun,
        yes: params.yes,
        interactive: params.interactive,
        dryRunMessage: 'Dry run complete: no changes were applied.',
        confirmMessage: `Apply deployment to stage "${params.stage}" in account ${params.target.accountId}?`,
        cancelMessage: 'Deployment cancelled by operator before apply.',
        checkpointRecord: params.existingRecord,
        onCheckpointCaptured: (path) => {
          checkpointPath = path;
        },
      }),
  });
  if (!outcome.applied || outcome.record === undefined) {
    return { applied: false, ready: false, checkpointPath };
  }

  return yield* finalizeDeployedStage({
    stage: params.stage,
    target: params.target,
    deployed: outcome.record,
    checkpointPath,
  });
});
