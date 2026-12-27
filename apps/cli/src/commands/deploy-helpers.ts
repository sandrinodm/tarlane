import { Effect } from 'effect';

import type { MigrationStateEvidence } from '../policy/migrations.ts';
import type { ConfigFileInput, DeploymentRecord, EffectiveSettings } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { LoadedRelease } from '../services/release.ts';

import { CliOperatorError } from '../errors.ts';
import { analyzeMigrationUpgrade, evaluateUpgradeEligibility } from '../policy/migrations.ts';
import { DEFAULT_EFFECTIVE_SETTINGS } from '../schemas.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { LocalFileStore } from '../services/local-files.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import {
  assertConsistentOptionalSecrets,
  collectDisabledSecrets,
  extractOptionalFeatureSecrets,
} from './secret-edits.ts';
import { assertPendingOnboardingPrivate } from './settings-review.ts';
import {
  confirmChange,
  formatCallbackLines,
  preflightExistingManagedStage,
  resolveConfigTargetOverrides,
} from './shared.ts';
import { incompleteStageGuidance } from './stage-guidance.ts';

/**
 * Extracts any existing deployment record from a stage inspection, refusing unsupported manifests,
 * unknown releases, and incomplete stages without explicit `--resume` and a safe tracked recovery
 * record.
 */
export const assertDeployableStageState = Effect.fnUntraced(function* (
  stage: string,
  inspected: StageInspectionResult,
  resume: boolean,
) {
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

  if (inspected.kind === 'incomplete') {
    if (inspected.partialRecord === undefined) {
      return yield* new CliOperatorError({
        reason: 'state_incomplete',
        message:
          `Stage "${stage}" is incomplete without a tracked deployment record (${inspected.detail}). ` +
          'Refusing to guess settings or overwrite existing resources automatically.',
        guidance: incompleteStageGuidance(stage, inspected),
      });
    }

    if (!resume) {
      return yield* new CliOperatorError({
        reason: 'state_incomplete',
        message: `Stage "${stage}" is in an incomplete state (${inspected.detail}).`,
        guidance: incompleteStageGuidance(stage, inspected),
      });
    }

    return {
      existingRecord: inspected.partialRecord,
      isExisting: true,
      expectedFingerprint: inspected.stateFingerprint,
      migrationEvidence: inspected.migrationEvidence,
    };
  }

  if (inspected.kind === 'installed') {
    return {
      existingRecord: inspected.record,
      isExisting: true,
      expectedFingerprint: inspected.stateFingerprint,
      migrationEvidence: inspected.migrationEvidence,
    };
  }

  return {
    existingRecord: undefined,
    isExisting: false,
    expectedFingerprint: inspected.stateFingerprint,
    migrationEvidence: undefined,
  };
});

/**
 * Validates required first-install inputs before any Cloudflare state store bootstrap or write:
 * requires an administrator email, keeps pending `workers.dev` onboarding strictly private, and
 * requires a login provider when the dashboard has a custom domain.
 */
export const validateFreshDeployInputs = Effect.fnUntraced(function* (params: {
  readonly settings: EffectiveSettings;
  readonly enabledProviders: ReadonlyArray<string>;
}) {
  const { settings, enabledProviders } = params;
  if (settings.adminEmail === undefined || settings.adminEmail.trim().length === 0) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message:
        'Fresh deployment requires a valid administrator email (adminEmail / TARLANE_ADMIN_EMAIL) before bootstrapping or writing to Cloudflare.',
      guidance:
        'Provide "adminEmail" in --config <file.json> (or run interactively) and retry. No Cloudflare resources were modified.',
    });
  }

  yield* assertPendingOnboardingPrivate({
    before: DEFAULT_EFFECTIVE_SETTINGS,
    after: settings,
    enabledProviders,
  });
  if (enabledProviders.length === 0 && settings.webDomain !== undefined) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message:
        'A first deployment with a custom dashboard domain requires at least one login provider (its callback URLs are already known).',
      guidance:
        'Configure GitHub, Google, Okta, or Auth0 in your config file or interactive wizard and retry.',
    });
  }

  return undefined;
});

/**
 * Verifies account/stage ownership, live storage/Worker bindings, live D1 migrations, and
 * upgrade/downgrade eligibility when redeploying an existing stage. Only `--resume` may continue
 * after a verified interrupted migration run.
 */
export const preflightExistingDeploy = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly release: LoadedRelease;
  readonly existingRecord: DeploymentRecord;
  readonly migrationEvidence: MigrationStateEvidence | undefined;
  readonly resume: boolean;
  readonly interrupted: boolean;
  readonly acknowledgeMaintenance: boolean;
}) {
  const { liveMigrations } = yield* preflightExistingManagedStage({
    stage: params.stage,
    target: params.target,
    record: params.existingRecord,
    failureReason: 'upgrade_blocked',
    recovery: params.resume
      ? {
          evidence: params.migrationEvidence,
          releaseMigrations: params.release.manifest.migrations,
          allowMissingWorkers: params.interrupted,
        }
      : undefined,
  });
  yield* evaluateUpgradeEligibility(params.existingRecord.releaseVersion, params.release.manifest);
  const migrationAnalysis = yield* analyzeMigrationUpgrade(
    liveMigrations,
    params.release.manifest.migrations,
  );
  if (
    migrationAnalysis.risk === 'breaking_maintenance_required' &&
    !params.acknowledgeMaintenance
  ) {
    return yield* new CliOperatorError({
      reason: 'upgrade_blocked',
      message:
        migrationAnalysis.maintenanceNotice ??
        'Breaking schema migrations require explicit maintenance acknowledgement.',
      guidance: `Capture a backup (\`tarlane backup --stage ${params.stage} --export-d1\`) and re-run with --acknowledge-maintenance.`,
    });
  }

  return undefined;
});

/**
 * Emits an honest read-only preview for a fresh `--dry-run` when the target Cloudflare account does
 * not have an Alchemy state store yet, without mutating or bootstrapping anything.
 */
export const printFreshBootstrapDryRunPreview = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly releaseVersion: string;
  readonly settings: EffectiveSettings;
  readonly enabledProviders: ReadonlyArray<string>;
  readonly requiredSecrets: ReadonlyArray<string>;
}) {
  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `Read-only dry-run preview for fresh stage "${params.stage}" (release ${params.releaseVersion}, account ${params.target.accountId}):`,
  );
  yield* console.writeOut(
    `  State store: absent in account ${params.target.accountId} (bootstrap required on first real \`tarlane deploy\`; skipped in --dry-run).`,
  );
  yield* console.writeOut(
    '  Planned creates on first confirmed deploy: ' +
      `${TARLANE_LOGICAL_IDS.database} (D1), ${TARLANE_LOGICAL_IDS.bucket} (R2), ` +
      `${TARLANE_LOGICAL_IDS.oidcReplayHashSecret}, ${TARLANE_LOGICAL_IDS.downloads}, ` +
      `${TARLANE_LOGICAL_IDS.sessionSecret}, ${TARLANE_LOGICAL_IDS.npmRegistry} (Worker), ` +
      `${TARLANE_LOGICAL_IDS.dockerRegistry} (Worker), ${TARLANE_LOGICAL_IDS.web} (Worker), ` +
      `${TARLANE_LOGICAL_IDS.seedAdminUser} (Action).`,
  );
  yield* console.writeOut(
    `  Auth policy: npm=${params.settings.registryRequireAuth ? 'private' : 'public'}, ` +
      `docker=${params.settings.dockerRequireAuth ? 'private' : 'public'}, ` +
      `dockerDelete=${params.settings.dockerEnableDelete ? 'enabled' : 'disabled'}`,
  );
  yield* console.writeOut(
    `  Login providers: ${params.enabledProviders.length > 0 ? params.enabledProviders.join(', ') : 'pending (two-step workers.dev onboarding)'}`,
  );
  yield* console.writeOut(
    `  Required secrets: ${params.requiredSecrets.length > 0 ? params.requiredSecrets.join(', ') : 'none'}`,
  );
  yield* console.writeOut(
    'Dry run complete: no state store bootstrap or Cloudflare writes occurred.',
  );
});

/**
 * Discloses and confirms initial Cloudflare state store bootstrap when absent.
 */
export const ensureStateStoreBootstrapped = Effect.fnUntraced(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly stateStoreExists: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly interactive: boolean;
}) {
  if (params.stateStoreExists || params.dryRun) {
    return undefined;
  }

  const console = yield* OperatorConsole;
  const engine = yield* DeploymentEngine;
  yield* console.writeOut(
    `Cloudflare account ${params.target.accountId} does not have an Alchemy state store Worker yet. ` +
      'Bootstrapping creates the account-level state store Worker used to track Tarlane deployments.',
  );
  const confirmed = yield* confirmChange({
    yes: params.yes,
    interactive: params.interactive,
    message: `Bootstrap Alchemy Cloudflare state store in account ${params.target.accountId}?`,
    initial: true,
  });
  if (!confirmed) {
    return yield* new CliOperatorError({
      reason: 'cancelled',
      message: 'Deployment cancelled before bootstrapping the Cloudflare state store.',
    });
  }

  yield* engine.bootstrapStateStore({ target: params.target });
  return undefined;
});

/**
 * Loads an optional deploy config file and verifies its declared stage, account, and profile do not
 * conflict with explicit CLI flags.
 */
export const loadDeployConfigInput = Effect.fnUntraced(function* (params: {
  readonly configFile: string | undefined;
  readonly cliStage: string | undefined;
  readonly cliAccount: string | undefined;
  readonly cliProfile: string | undefined;
}) {
  const configInput =
    params.configFile !== undefined
      ? yield* (yield* LocalFileStore).readConfigFile(params.configFile)
      : undefined;
  yield* assertConsistentOptionalSecrets(configInput);
  const overrides = yield* resolveConfigTargetOverrides({
    cliStage: params.cliStage,
    cliAccount: params.cliAccount,
    cliProfile: params.cliProfile,
    configInput,
  });
  return { configInput, ...overrides };
});

/**
 * Prints validation warnings and OAuth callback instructions for custom dashboard domains.
 */
export const printDeployGuidance = Effect.fnUntraced(function* (
  warnings: ReadonlyArray<string>,
  webDomain: string | undefined,
) {
  const console = yield* OperatorConsole;
  for (const warning of warnings) {
    yield* console.writeOut(`Warning: ${warning}`);
  }

  if (webDomain !== undefined) {
    for (const line of formatCallbackLines(webDomain)) {
      yield* console.writeOut(line);
    }
  }
});

/**
 * Merges optional feature secret names from an existing deployment and an optional config file,
 * leaving out existing ones the config file disables.
 */
export function collectDeployOptionalSecrets(
  existingRecord: DeploymentRecord | undefined,
  configInput: ConfigFileInput | undefined,
): ReadonlySet<string> {
  const optionalSecrets = extractOptionalFeatureSecrets(
    existingRecord?.requiredSecrets ?? [],
    collectDisabledSecrets(configInput),
  );
  for (const name of configInput?.enabledOptionalSecrets ?? []) {
    optionalSecrets.add(name);
  }

  return optionalSecrets;
}
