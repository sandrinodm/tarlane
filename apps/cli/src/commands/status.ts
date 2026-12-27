import { Effect } from 'effect';

import type { StageInspectionResult } from '../services/engine.ts';

import { CliOperatorError } from '../errors.ts';
import { encodeJsonPretty } from '../json.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { validateStageName } from './shared.ts';
import { incompleteStageGuidance } from './stage-guidance.ts';

/**
 * Options for the read-only `tarlane status` command.
 */
export interface StatusCommandOptions {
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
   * Emit machine-readable JSON summary (strictly free of secrets and raw state).
   */
  readonly json?: boolean | undefined;
}

/**
 * Safe non-secret JSON output shape for `tarlane status --json`.
 */
type SafeStatusPayload =
  | { readonly status: 'not_installed'; readonly accountId: string; readonly stage: string }
  | {
      readonly status: 'incomplete';
      readonly accountId: string;
      readonly stage: string;
      readonly presentResources: ReadonlyArray<string>;
      readonly missingResources: ReadonlyArray<string>;
      readonly detail: string;
    }
  | {
      readonly status: 'unsupported_manifest';
      readonly accountId: string;
      readonly stage: string;
      readonly schemaVersion: number;
    }
  | {
      readonly status: 'unknown_release';
      readonly accountId: string;
      readonly stage: string;
      readonly releaseVersion: string;
    }
  | {
      readonly status: 'installed';
      readonly accountId: string;
      readonly stage: string;
      readonly releaseVersion: string;
      readonly onboarding: {
        readonly status: 'pending_provider' | 'configured';
        readonly domainMode: 'custom' | 'workers_dev';
        readonly adminSeedConfigured: boolean;
      };
      readonly urls: {
        readonly web: string;
        readonly npmRegistry: string;
        readonly dockerRegistry: string;
      };
      readonly resources: {
        readonly databaseId: string;
        readonly databaseName: string;
        readonly bucketName: string;
        readonly downloadsDataset: string;
        readonly npmWorkerName: string;
        readonly dockerWorkerName: string;
        readonly webWorkerName: string;
      };
      readonly configuration: {
        readonly logLevel: string;
        readonly registryRequireAuth: boolean;
        readonly dockerRequireAuth: boolean;
        readonly dockerEnableDelete: boolean;
        readonly privateNotFoundMode: 'hide' | 'reveal';
        readonly enabledProviders: ReadonlyArray<string>;
        readonly requiredSecrets: ReadonlyArray<string>;
        readonly appliedMigrations: number;
      };
    };

/**
 * Projects an inspection result onto a safe, non-secret JSON payload.
 */
function buildSafeStatusJson(
  accountId: string,
  stage: string,
  inspected: StageInspectionResult,
): SafeStatusPayload {
  switch (inspected.kind) {
    case 'not_installed':
      return { status: 'not_installed', accountId, stage };
    case 'incomplete':
      return {
        status: 'incomplete',
        accountId,
        stage,
        presentResources: inspected.presentResources,
        missingResources: inspected.missingResources,
        detail: inspected.detail,
      };
    case 'unsupported_manifest':
      return {
        status: 'unsupported_manifest',
        accountId,
        stage,
        schemaVersion: inspected.schemaVersion,
      };
    case 'unknown_release':
      return {
        status: 'unknown_release',
        accountId,
        stage,
        releaseVersion: inspected.releaseVersion,
      };
    case 'installed': {
      const { record } = inspected;
      return {
        status: 'installed',
        accountId: record.accountId,
        stage: record.stage,
        releaseVersion: record.releaseVersion,
        onboarding: record.onboarding,
        urls: record.urls,
        resources: {
          databaseId: record.resources.databaseId,
          databaseName: record.resources.databaseName,
          bucketName: record.resources.bucketName,
          downloadsDataset: record.resources.downloadsDataset,
          npmWorkerName: record.resources.npmWorkerName,
          dockerWorkerName: record.resources.dockerWorkerName,
          webWorkerName: record.resources.webWorkerName,
        },
        configuration: {
          logLevel: record.settings.logLevel,
          registryRequireAuth: record.settings.registryRequireAuth,
          dockerRequireAuth: record.settings.dockerRequireAuth,
          dockerEnableDelete: record.settings.dockerEnableDelete,
          privateNotFoundMode: record.settings.privateNotFoundMode,
          enabledProviders: record.enabledProviders,
          requiredSecrets: record.requiredSecrets,
          appliedMigrations: record.migrations.length,
        },
      };
    }
    default: {
      const exhaustive: never = inspected;
      return exhaustive;
    }
  }
}

/**
 * Writes a readable status report without printing raw state, secrets, or plan internals.
 */
const printHumanStatus = Effect.fnUntraced(function* (
  accountId: string,
  stage: string,
  inspected: StageInspectionResult,
) {
  const console = yield* OperatorConsole;
  yield* console.writeOut(`Tarlane Status — stage "${stage}" (account ${accountId})`);

  if (inspected.kind === 'not_installed') {
    yield* console.writeOut(
      `  State: not installed (Cloudflare state store ${inspected.stateStoreExists ? 'present' : 'not initialized'})`,
    );
    return;
  }

  if (inspected.kind === 'incomplete') {
    yield* console.writeOut(`  State: incomplete (${inspected.detail})`);
    yield* console.writeOut(
      `  Present resources: ${inspected.presentResources.join(', ') || 'none'}`,
    );
    yield* console.writeOut(
      `  Missing resources: ${inspected.missingResources.join(', ') || 'none'}`,
    );
    return;
  }

  if (inspected.kind === 'unsupported_manifest') {
    yield* console.writeOut(
      `  State: unsupported manifest schema version (${inspected.schemaVersion})`,
    );
    return;
  }

  if (inspected.kind === 'unknown_release') {
    yield* console.writeOut(`  State: unknown release version (${inspected.releaseVersion})`);
    return;
  }

  const { record } = inspected;
  yield* console.writeOut(`  Release:             ${record.releaseVersion}`);
  yield* console.writeOut(
    `  Onboarding:          ${record.onboarding.status} (${record.onboarding.domainMode})`,
  );
  yield* console.writeOut(`  Dashboard URL:       ${record.urls.web}`);
  yield* console.writeOut(`  npm Registry URL:    ${record.urls.npmRegistry}`);
  yield* console.writeOut(`  Docker Registry URL: ${record.urls.dockerRegistry}`);
  yield* console.writeOut(
    `  D1 Database:         ${record.resources.databaseName} (${record.resources.databaseId})`,
  );
  yield* console.writeOut(`  R2 Bucket:           ${record.resources.bucketName}`);
  yield* console.writeOut(`  Analytics Dataset:   ${record.resources.downloadsDataset}`);
  yield* console.writeOut(
    `  Workers:             npm=${record.resources.npmWorkerName}, docker=${record.resources.dockerWorkerName}, web=${record.resources.webWorkerName}`,
  );
  yield* console.writeOut(
    `  Auth Policy:         npm=${record.settings.registryRequireAuth ? 'private' : 'public'}, docker=${record.settings.dockerRequireAuth ? 'private' : 'public'}, dockerDelete=${record.settings.dockerEnableDelete ? 'enabled' : 'disabled'}`,
  );
  yield* console.writeOut(
    `  Login Providers:     ${record.enabledProviders.length > 0 ? record.enabledProviders.join(', ') : 'none (dashboard login disabled)'}`,
  );
  yield* console.writeOut(
    `  Required Secrets:    ${record.requiredSecrets.length > 0 ? record.requiredSecrets.join(', ') : 'none'}`,
  );
  yield* console.writeOut(`  Applied Migrations:  ${record.migrations.length}`);
});

/**
 * Executes `tarlane status` (strictly read-only; never creates or upgrades Alchemy's state store).
 */
export const runStatus = Effect.fn('Cli.runStatus')(function* (
  options: StatusCommandOptions,
): Effect.fn.Return<
  StageInspectionResult,
  CliOperatorError,
  CloudflareAuth | DeploymentEngine | OperatorConsole
> {
  const stage = yield* validateStageName(options.stage);
  const auth = yield* CloudflareAuth;
  const engine = yield* DeploymentEngine;
  const console = yield* OperatorConsole;

  const target = yield* auth.resolveTarget({
    requestedAccountId: options.account,
    profile: options.profile,
    interactive: false,
  });
  const inspected = yield* engine.inspectStage({ target, stage });
  if (options.json) {
    const encoded = yield* encodeJsonPretty(
      buildSafeStatusJson(target.accountId, stage, inspected),
    );
    yield* console.writeOut(encoded);
  } else {
    yield* printHumanStatus(target.accountId, stage, inspected);
  }

  switch (inspected.kind) {
    case 'installed':
      return inspected;
    case 'not_installed':
      return yield* new CliOperatorError({
        reason: 'state_not_found',
        message: `No Tarlane installation found for stage "${stage}" in account ${target.accountId}.`,
        guidance: `Run \`tarlane deploy --stage ${stage}\` to create a new installation.`,
      });
    case 'incomplete':
      return yield* new CliOperatorError({
        reason: 'state_incomplete',
        message: `Tarlane stage "${stage}" is incomplete: ${inspected.detail}`,
        guidance: incompleteStageGuidance(stage, inspected),
      });
    case 'unsupported_manifest':
      return yield* new CliOperatorError({
        reason: 'state_unsupported_manifest',
        message: `Tarlane stage "${stage}" uses unsupported deployment manifest schema version ${inspected.schemaVersion}.`,
        guidance: 'Upgrade to a newer @tarlane/cli release that supports this schema version.',
      });
    case 'unknown_release':
      return yield* new CliOperatorError({
        reason: 'state_unknown_release',
        message: `Tarlane stage "${stage}" records an unrecognized release version "${inspected.releaseVersion}".`,
        guidance: 'Verify remote deployment metadata before running mutating commands.',
      });
    default: {
      const exhaustive: never = inspected;
      return exhaustive;
    }
  }
});
