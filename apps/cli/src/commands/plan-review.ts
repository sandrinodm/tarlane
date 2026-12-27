import { Effect } from 'effect';

import type { EvaluatedPlan } from '../policy/plan-safety.ts';
import type { DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { LocalFileStore } from '../services/local-files.ts';

import { CliOperatorError } from '../errors.ts';
import { assertSafePlan } from '../policy/plan-safety.ts';
import { OperatorConsole } from '../services/console.ts';
import { captureRecoveryRecord } from './recovery-record.ts';
import { confirmChange, formatPlanSummaryLines } from './shared.ts';

/**
 * Options for reviewing, validating, confirming, and optionally checkpointing an evaluated plan.
 */
export interface ReviewAndConfirmPlanOptions {
  /**
   * Evaluated plan produced inside the open Alchemy stage lease.
   */
  readonly plan: EvaluatedPlan;

  /**
   * Target Cloudflare account and credentials.
   */
  readonly target: ResolvedCloudflareTarget;

  /**
   * Whether the stage already has deployed resources.
   */
  readonly isExistingDeployment: boolean;

  /**
   * State fingerprint captured during preflight inspection.
   */
  readonly expectedStateFingerprint?: string | undefined;

  /**
   * When `true`, prints the plan, runs all safety assertions, and declines apply.
   */
  readonly dryRun: boolean;

  /**
   * When `true`, skips the interactive confirmation prompt (never bypasses safety checks).
   */
  readonly yes: boolean;

  /**
   * Whether the command may prompt (a terminal without `--non-interactive`).
   */
  readonly interactive: boolean;

  /**
   * Message printed when `dryRun` is enabled.
   */
  readonly dryRunMessage: string;

  /**
   * Confirmation prompt message shown when `yes` is `false`.
   */
  readonly confirmMessage: string;

  /**
   * Cancellation error message emitted when the operator declines confirmation.
   */
  readonly cancelMessage: string;

  /**
   * Existing deployment record used to capture a pre-change checkpoint when provided.
   */
  readonly checkpointRecord?: DeploymentRecord | undefined;

  /**
   * Optional custom output path for the pre-change checkpoint.
   */
  readonly checkpointOutPath?: string | undefined;

  /**
   * Optional custom checkpoint log formatter.
   */
  readonly formatCheckpointLine?: (captured: {
    readonly path: string;
    readonly bookmark: string;
  }) => string;

  /**
   * Callback receiving the written checkpoint path when captured.
   */
  readonly onCheckpointCaptured?: (path: string) => void;
}

/**
 * Shared plan review gate used by `deploy`, `configure`, `upgrade`, and `rollback`. Always runs
 * `assertSafePlan` before checking `--dry-run` or `--yes`, and captures a pre-change checkpoint
 * whenever modifying an existing managed deployment.
 */
export const reviewAndConfirmPlan = Effect.fnUntraced(function* (
  options: ReviewAndConfirmPlanOptions,
): Effect.fn.Return<boolean, CliOperatorError, CloudflareOps | LocalFileStore | OperatorConsole> {
  const console = yield* OperatorConsole;
  for (const line of formatPlanSummaryLines(options.plan)) {
    yield* console.writeOut(line);
  }

  yield* assertSafePlan({
    plan: options.plan,
    isExistingDeployment: options.isExistingDeployment,
    expectedStateFingerprint: options.expectedStateFingerprint,
  });
  if (options.dryRun) {
    yield* console.writeOut(options.dryRunMessage);
    return false;
  }

  const confirmed = yield* confirmChange({
    yes: options.yes,
    interactive: options.interactive,
    message: options.confirmMessage,
    initial: false,
  });
  if (!confirmed) {
    return yield* new CliOperatorError({
      reason: 'cancelled',
      message: options.cancelMessage,
    });
  }

  if (options.checkpointRecord !== undefined) {
    const captured = yield* captureRecoveryRecord({
      target: options.target,
      record: options.checkpointRecord,
      kind: 'checkpoint',
      outPath: options.checkpointOutPath,
    });
    options.onCheckpointCaptured?.(captured.path);
    const line =
      options.formatCheckpointLine !== undefined
        ? options.formatCheckpointLine({
            path: captured.path,
            bookmark: captured.backup.d1Bookmark.bookmark,
          })
        : `Captured pre-change checkpoint: ${captured.path}`;
    yield* console.writeOut(line);
  }

  return true;
});
