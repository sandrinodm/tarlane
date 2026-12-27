import { Effect } from 'effect';

import type { OperatorErrorReason } from '../errors.ts';
import type { DoctorCheckResult } from '../policy/doctor.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { StageInspectionResult } from '../services/engine.ts';
import type { HealthProber } from '../services/prober.ts';

import { CliOperatorError } from '../errors.ts';
import { encodeJsonPretty } from '../json.ts';
import { DOCTOR_SCOPE_NOTICE } from '../policy/doctor.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { executeDoctorChecks, formatDoctorMarker, validateStageName } from './shared.ts';
import { incompleteStageGuidance } from './stage-guidance.ts';

/**
 * Options for the read-only `tarlane doctor` command.
 */
export interface DoctorCommandOptions {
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
   * Emit machine-readable JSON diagnostics.
   */
  readonly json?: boolean | undefined;
}

/**
 * Maps a non-installed `StageInspectionResult` kind into its corresponding error reason.
 */
function reasonForUninstalledKind(
  kind: Exclude<StageInspectionResult['kind'], 'installed'>,
): OperatorErrorReason {
  switch (kind) {
    case 'not_installed':
      return 'state_not_found';
    case 'unsupported_manifest':
      return 'state_unsupported_manifest';
    case 'unknown_release':
      return 'state_unknown_release';
    case 'incomplete':
      return 'state_incomplete';
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

/**
 * Selects the next step for a stage that doctor cannot check.
 */
function guidanceForUninstalledStage(
  stage: string,
  inspected: Exclude<StageInspectionResult, { readonly kind: 'installed' }>,
): string {
  return inspected.kind === 'incomplete'
    ? incompleteStageGuidance(stage, inspected)
    : 'Run `tarlane status` to inspect the stage before running `tarlane doctor`.';
}

/**
 * Executes `tarlane doctor` (strictly read-only).
 */
export const runDoctor = Effect.fn('Cli.runDoctor')(function* (
  options: DoctorCommandOptions,
): Effect.fn.Return<
  ReadonlyArray<DoctorCheckResult>,
  CliOperatorError,
  CloudflareAuth | CloudflareOps | DeploymentEngine | HealthProber | OperatorConsole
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
  if (inspected.kind !== 'installed') {
    return yield* new CliOperatorError({
      reason: reasonForUninstalledKind(inspected.kind),
      message: `Cannot run doctor on stage "${stage}": installation state is "${inspected.kind}".`,
      guidance: guidanceForUninstalledStage(stage, inspected),
    });
  }

  if (inspected.record.accountId.toLowerCase() !== target.accountId.toLowerCase()) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message: `Stage "${stage}" belongs to account "${inspected.record.accountId}", not "${target.accountId}".`,
    });
  }

  if (inspected.record.stage !== stage) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `Persisted deployment record belongs to stage "${inspected.record.stage}", not "${stage}".`,
    });
  }

  const { checks, passed } = yield* executeDoctorChecks({
    target,
    record: inspected.record,
  });

  if (options.json) {
    const encoded = yield* encodeJsonPretty({
      stage,
      accountId: target.accountId,
      releaseVersion: inspected.record.releaseVersion,
      healthy: passed,
      scopeNotice: DOCTOR_SCOPE_NOTICE,
      checks,
    });
    yield* console.writeOut(encoded);
  } else {
    yield* console.writeOut(
      `Tarlane Doctor — stage "${stage}" (release ${inspected.record.releaseVersion}, account ${target.accountId})`,
    );
    for (const check of checks) {
      yield* console.writeOut(
        `  [${formatDoctorMarker(check.status)}] ${check.label}: ${check.detail}`,
      );
    }

    yield* console.writeOut(`Note: ${DOCTOR_SCOPE_NOTICE}`);
  }

  if (!passed) {
    const failedLabels = checks
      .filter((check) => check.required && check.status !== 'pass')
      .map((check) => check.label);
    return yield* new CliOperatorError({
      reason: 'probe_failed',
      message: `Doctor failed required check(s): ${failedLabels.join(', ')}.`,
      guidance: 'Resolve the failing check(s) above and re-run `tarlane doctor`.',
    });
  }

  return checks;
});
