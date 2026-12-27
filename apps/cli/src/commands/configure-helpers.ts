import { Effect } from 'effect';

import type { SettingsDiffResult } from '../policy/settings.ts';
import type { ConfigFileInput, DeploymentRecord, EffectiveSettings } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { LoadedRelease } from '../services/release.ts';
import type { LoginProviderId } from '../stack/stack.ts';

import { CliOperatorError } from '../errors.ts';
import { npxCommand } from '../policy/cli-command.ts';
import { analyzeMigrationUpgrade } from '../policy/migrations.ts';
import { compareSemVer } from '../policy/semver.ts';
import { mergeEffectiveSettings } from '../policy/settings.ts';
import { OperatorConsole } from '../services/console.ts';
import { collectDisabledSecrets, extractOptionalFeatureSecrets } from './secret-edits.ts';
import { printSettingsChanges } from './settings-review.ts';
import { preflightExistingManagedStage } from './shared.ts';
import { incompleteStageGuidance } from './stage-guidance.ts';

/**
 * Mutable copy of `ConfigFileInput` used while layering explicit provider disablements.
 */
type MutableConfigFileInput = { -readonly [K in keyof ConfigFileInput]: ConfigFileInput[K] };

/**
 * Applies explicit provider disablement edits onto a `ConfigFileInput` patch.
 */
function applyDisabledProviders(
  patch: ConfigFileInput,
  disabled: ReadonlyArray<LoginProviderId>,
): ConfigFileInput {
  const next: MutableConfigFileInput = { ...patch };
  for (const provider of disabled) {
    if (provider === 'github') {
      next.githubClientId = null;
    } else if (provider === 'google') {
      next.googleClientId = null;
    } else if (provider === 'okta') {
      next.oktaIssuer = null;
      next.oktaClientId = null;
      next.oktaTokenAuthMethod = null;
      next.oktaUniversalLogoutEnabled = false;
      next.oktaUniversalLogoutIssuer = null;
      next.oktaUniversalLogoutRevokeRegistryTokens = false;
    } else {
      next.auth0Issuer = null;
      next.auth0ClientId = null;
      next.auth0TokenAuthMethod = null;
      next.auth0AllowedConnections = null;
      next.auth0BackchannelLogoutEnabled = false;
    }
  }

  return next;
}

/**
 * Computes merged settings, explicitly disabled secrets, and enabled optional feature secrets. An
 * optional secret disabled by a flag stays disabled even if the config file enables it.
 */
export function computeConfigureEdits(params: {
  readonly baseSettings: EffectiveSettings;
  readonly previousRequiredSecrets: ReadonlyArray<string>;
  readonly filePatch: ConfigFileInput | undefined;
  readonly inlineEdits: ConfigFileInput | undefined;
  readonly disableProviders: ReadonlyArray<LoginProviderId>;
  readonly disableOptionalSecrets: ReadonlyArray<string>;
}) {
  const combinedPatch = applyDisabledProviders(
    { ...params.filePatch, ...params.inlineEdits },
    params.disableProviders,
  );
  const mergedSettings = mergeEffectiveSettings(params.baseSettings, combinedPatch);
  const explicitlyDisabled = new Set([
    ...collectDisabledSecrets(params.filePatch),
    ...collectDisabledSecrets(combinedPatch),
    ...params.disableOptionalSecrets,
  ]);
  const optionalSecrets = extractOptionalFeatureSecrets(
    params.previousRequiredSecrets,
    explicitlyDisabled,
  );
  for (const name of [
    ...(params.filePatch?.enabledOptionalSecrets ?? []),
    ...(params.inlineEdits?.enabledOptionalSecrets ?? []),
  ]) {
    if (!explicitlyDisabled.has(name)) {
      optionalSecrets.add(name);
    }
  }

  return { mergedSettings, explicitlyDisabled, optionalSecrets };
}

/**
 * Resolves the baseline settings and preflight verification checks for `tarlane configure`. Refuses
 * missing, incomplete, mismatched-version, drifted-migration, or mismatched-storage stages before
 * any plan runs.
 */
export const resolveConfigureBaseline = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly target: ResolvedCloudflareTarget;
  readonly release: LoadedRelease;
  readonly inspected: StageInspectionResult;
}): Effect.fn.Return<
  {
    readonly baseSettings: EffectiveSettings;
    readonly previousRequiredSecrets: ReadonlyArray<string>;
    readonly existingRecord: DeploymentRecord;
    readonly expectedFingerprint: string;
  },
  CliOperatorError,
  CloudflareOps | OperatorConsole
> {
  const { inspected, stage, target, release } = params;
  if (inspected.kind === 'not_installed') {
    return yield* new CliOperatorError({
      reason: 'state_not_found',
      message: `No existing Tarlane deployment found for stage "${stage}" in account ${target.accountId}.`,
      guidance: `Use \`tarlane deploy --stage ${stage}\` to create a new deployment.`,
    });
  }

  if (inspected.kind === 'unsupported_manifest') {
    return yield* new CliOperatorError({
      reason: 'state_unsupported_manifest',
      message: `Stage "${stage}" uses unsupported manifest schema version ${inspected.schemaVersion}.`,
    });
  }

  if (inspected.kind === 'unknown_release') {
    return yield* new CliOperatorError({
      reason: 'state_unknown_release',
      message: `Stage "${stage}" records an unknown release version "${inspected.releaseVersion}".`,
    });
  }

  if (inspected.kind === 'incomplete') {
    return yield* new CliOperatorError({
      reason: 'state_incomplete',
      message: `Stage "${stage}" is incomplete (${inspected.detail}).`,
      guidance: incompleteStageGuidance(stage, inspected),
    });
  }

  const { record } = inspected;
  const versionOrder = yield* compareSemVer(record.releaseVersion, release.manifest.releaseVersion);
  if (versionOrder !== 0) {
    return yield* new CliOperatorError({
      reason: versionOrder > 0 ? 'downgrade_blocked' : 'upgrade_blocked',
      message:
        `Stage "${stage}" is running release ${record.releaseVersion}, but this CLI is ` +
        `packaged for ${release.manifest.releaseVersion}.`,
      guidance:
        `Use the installed package version for configuration-only changes: ` +
        `\`${npxCommand(record.releaseVersion, `configure --stage ${stage}`)}\`` +
        (versionOrder < 0 ? `, or run \`tarlane upgrade --stage ${stage}\` first.` : '.'),
    });
  }

  yield* preflightExistingManagedStage({
    stage,
    target,
    record,
    failureReason: 'safety_blocked',
  });

  const migrationAnalysis = yield* analyzeMigrationUpgrade(
    record.migrations,
    release.manifest.migrations,
  );
  if (migrationAnalysis.pending.length > 0) {
    return yield* new CliOperatorError({
      reason: 'upgrade_blocked',
      message:
        `Stage "${stage}" has ${migrationAnalysis.pending.length} pending migration(s) for ` +
        `release ${release.manifest.releaseVersion}; \`configure\` must not apply schema migrations.`,
      guidance: `Run \`tarlane upgrade --stage ${stage}\` to review and apply schema changes safely.`,
    });
  }

  return {
    baseSettings: record.settings,
    previousRequiredSecrets: record.requiredSecrets,
    existingRecord: record,
    expectedFingerprint: inspected.stateFingerprint,
  };
});

/**
 * Prints the setting and secret changes, operational impact notices, and validation warnings.
 */
export const printConfigurePreview = Effect.fnUntraced(function* (params: {
  readonly stage: string;
  readonly releaseVersion: string;
  readonly accountId: string;
  readonly diff: SettingsDiffResult;
  readonly previousRequiredSecrets: ReadonlyArray<string>;
  readonly requiredSecrets: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}) {
  const console = yield* OperatorConsole;
  yield* console.writeOut(
    `Tarlane Configure — stage "${params.stage}" | release ${params.releaseVersion} | account ${params.accountId}`,
  );
  yield* printSettingsChanges({
    diff: params.diff,
    previousRequiredSecrets: params.previousRequiredSecrets,
    requiredSecrets: params.requiredSecrets,
  });

  for (const warning of params.warnings) {
    yield* console.writeOut(`  Warning: ${warning}`);
  }
});
