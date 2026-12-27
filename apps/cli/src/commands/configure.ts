import { Effect } from 'effect';

import type { ConfigFileInput, DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { HealthProber } from '../services/prober.ts';
import type { LoginProviderId } from '../stack/stack.ts';

import { CliOperatorError } from '../errors.ts';
import {
  desiredSecretNames,
  diffEffectiveSettings,
  validateDeploymentSettings,
} from '../policy/settings.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { LocalFileStore } from '../services/local-files.ts';
import { ReleaseLoader } from '../services/release.ts';
import {
  computeConfigureEdits,
  printConfigurePreview,
  resolveConfigureBaseline,
} from './configure-helpers.ts';
import { reviewAndConfirmPlan } from './plan-review.ts';
import { assertConsistentOptionalSecrets } from './secret-edits.ts';
import { assertPendingOnboardingPrivate } from './settings-review.ts';
import {
  assertSettingsTargetConsistency,
  collectOperatorSecrets,
  executeDoctorChecks,
  formatDoctorMarker,
  resolveConfigTargetOverrides,
} from './shared.ts';

/**
 * Options for the `tarlane configure` command.
 */
export interface ConfigureCommandOptions {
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
   * Optional path to a non-secret JSON configuration patch file.
   */
  readonly configFile?: string | undefined;

  /**
   * Explicit inline non-secret setting edits (preserving all omitted fields).
   */
  readonly edits?: ConfigFileInput | undefined;

  /**
   * Optional login provider(s) explicitly disabled by this configure operation.
   */
  readonly disableProviders?: ReadonlyArray<LoginProviderId> | undefined;

  /**
   * Optional optional-feature secret names explicitly disabled by this configure operation.
   */
  readonly disableOptionalSecrets?: ReadonlyArray<string> | undefined;

  /**
   * Preview diffs and plan without applying changes.
   */
  readonly dryRun?: boolean | undefined;

  /**
   * Disable interactive prompts.
   */
  readonly nonInteractive?: boolean | undefined;

  /**
   * Confirm safe changes without an interactive yes/no prompt (never overrides safety checks).
   */
  readonly yes?: boolean | undefined;

  /**
   * Environment map for reading operator secrets (defaults to `process.env`).
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Result returned by `runConfigure`.
 */
export interface ConfigureCommandResult {
  /**
   * Whether changes were applied to Cloudflare.
   */
  readonly applied: boolean;

  /**
   * Non-secret diff entries previewed to the operator.
   */
  readonly changedFields: ReadonlyArray<string>;

  /**
   * Operational impact notices emitted (OIDC audience, OAuth callbacks).
   */
  readonly impactNotices: ReadonlyArray<string>;

  /**
   * Updated deployment record when applied.
   */
  readonly record?: DeploymentRecord | undefined;

  /**
   * Pre-change checkpoint path captured before applying changes.
   */
  readonly checkpointPath?: string | undefined;
}

/**
 * Loads an optional patch config file and validates that its target fields do not conflict with
 * explicit CLI `--stage`, `--account`, or `--profile` flags.
 */
const loadConfigureInputs = Effect.fnUntraced(function* (options: ConfigureCommandOptions) {
  const files = yield* LocalFileStore;
  const filePatch =
    options.configFile !== undefined ? yield* files.readConfigFile(options.configFile) : undefined;
  yield* assertConsistentOptionalSecrets(filePatch);
  const overrides = yield* resolveConfigTargetOverrides({
    cliStage: options.stage,
    cliAccount: options.account,
    cliProfile: options.profile,
    configInput: filePatch,
  });
  return {
    filePatch,
    stage: overrides.stage,
    requestedAccountId: overrides.requestedAccountId,
    requestedProfile: overrides.requestedProfile,
  };
});

/**
 * Runs post-configure doctor probes and returns the finalized `ConfigureCommandResult`.
 */
const verifyConfiguredStage = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly record: DeploymentRecord;
  readonly changedFields: ReadonlyArray<string>;
  readonly impactNotices: ReadonlyArray<string>;
  readonly checkpointPath?: string | undefined;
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
      message: `Configuration changes were APPLIED to stage "${params.stage}", but post-apply verification failed.`,
      guidance: `${params.checkpointPath ? `Pre-change checkpoint: ${params.checkpointPath}. ` : ''}Run \`tarlane doctor --stage ${params.stage}\`.`,
    });
  }

  yield* console.writeOut(`Configuration updated and verified for stage "${params.stage}".`);
  return {
    applied: true,
    changedFields: params.changedFields,
    impactNotices: params.impactNotices,
    record: params.record,
    checkpointPath: params.checkpointPath,
  } satisfies ConfigureCommandResult;
});

/**
 * Merges, validates, and previews configuration changes and required secrets before planning.
 */
const prepareValidatedConfigure = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly releaseVersion: string;
  readonly baseline: {
    readonly baseSettings: DeploymentRecord['settings'];
    readonly previousRequiredSecrets: ReadonlyArray<string>;
  };
  readonly filePatch: ConfigFileInput | undefined;
  readonly options: ConfigureCommandOptions;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly interactive: boolean;
}) {
  const { mergedSettings, explicitlyDisabled, optionalSecrets } = computeConfigureEdits({
    baseSettings: params.baseline.baseSettings,
    previousRequiredSecrets: params.baseline.previousRequiredSecrets,
    filePatch: params.filePatch,
    inlineEdits: params.options.edits,
    disableProviders: params.options.disableProviders ?? [],
    disableOptionalSecrets: params.options.disableOptionalSecrets ?? [],
  });
  yield* assertSettingsTargetConsistency({
    stage: params.stage,
    targetAccountId: params.target.accountId,
    settings: mergedSettings,
  });
  const { secrets } = yield* collectOperatorSecrets({
    previousRequiredSecrets: params.baseline.previousRequiredSecrets,
    desiredRequiredSecrets: desiredSecretNames(mergedSettings, optionalSecrets),
    explicitlyDisabledSecrets: explicitlyDisabled,
    env: params.env,
    interactive: params.interactive,
  });
  const validated = yield* validateDeploymentSettings(params.stage, mergedSettings, secrets);
  yield* assertPendingOnboardingPrivate({
    before: params.baseline.baseSettings,
    after: validated.snapshot,
    enabledProviders: validated.enabledProviders,
  });
  const diff = diffEffectiveSettings(params.baseline.baseSettings, validated.snapshot);
  yield* printConfigurePreview({
    stage: params.stage,
    releaseVersion: params.releaseVersion,
    accountId: params.target.accountId,
    diff,
    previousRequiredSecrets: params.baseline.previousRequiredSecrets,
    requiredSecrets: validated.requiredSecrets,
    warnings: validated.warnings,
  });
  return { secrets, validated, diff };
});

/**
 * Executes `tarlane configure`.
 */
export const runConfigure = Effect.fn('Cli.runConfigure')(function* (
  options: ConfigureCommandOptions,
): Effect.fn.Return<
  ConfigureCommandResult,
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
  const engine = yield* DeploymentEngine;
  const interactive = !options.nonInteractive && (yield* console.isInteractive);

  const { filePatch, stage, requestedAccountId, requestedProfile } =
    yield* loadConfigureInputs(options);
  const release = yield* releaseLoader.loadRelease;
  const target = yield* auth.resolveTarget({
    requestedAccountId,
    profile: requestedProfile,
    interactive,
  });
  const inspected = yield* engine.inspectStage({ target, stage });
  const baseline = yield* resolveConfigureBaseline({
    stage,
    target,
    release,
    inspected,
  });
  const { secrets, validated, diff } = yield* prepareValidatedConfigure({
    stage,
    target,
    releaseVersion: release.manifest.releaseVersion,
    baseline,
    filePatch,
    options,
    env,
    interactive,
  });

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
        expectedStateFingerprint: baseline.expectedFingerprint,
        dryRun: Boolean(options.dryRun),
        yes: Boolean(options.yes),
        interactive,
        dryRunMessage: 'Dry run complete: no configuration changes were applied.',
        confirmMessage: `Apply configuration changes to stage "${stage}" in account ${target.accountId}?`,
        cancelMessage: 'Configuration update cancelled by operator.',
        checkpointRecord: baseline.existingRecord,
        onCheckpointCaptured: (path) => {
          checkpointPath = path;
        },
      }),
  });
  const changedFields = diff.changes.map((c) => c.field);
  if (!outcome.applied || outcome.record === undefined) {
    return { applied: false, changedFields, impactNotices: diff.impactNotices, checkpointPath };
  }

  return yield* verifyConfiguredStage({
    stage,
    target,
    record: outcome.record,
    changedFields,
    impactNotices: diff.impactNotices,
    checkpointPath,
  });
});
