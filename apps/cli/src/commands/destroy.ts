import { Effect } from 'effect';

import type { ResolvedCloudflareTarget } from '../services/auth.ts';
import type { StageStorage } from '../services/engine-destroy.ts';

import { CliOperatorError } from '../errors.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { CloudflareOps } from '../services/cloudflare-ops.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { formatPlanSummaryLines, validateStageName } from './shared.ts';
import { readableRecord } from './stage-guidance.ts';

/**
 * Options for the `tarlane destroy` command.
 */
export interface DestroyCommandOptions {
  /**
   * Stage to delete. It has no default.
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
   * Show what would be deleted without deleting anything.
   */
  readonly dryRun?: boolean | undefined;

  /**
   * Also delete a database that holds users, packages, images or credentials.
   */
  readonly deleteData?: boolean | undefined;

  /**
   * Stage name repeated as confirmation, which replaces the prompt.
   */
  readonly confirm?: string | undefined;

  /**
   * Disable interactive prompts.
   */
  readonly nonInteractive?: boolean | undefined;
}

/**
 * Next step for a database with data. `tarlane backup` needs a deployment record, which a failed
 * first install doesn't have.
 */
function exportGuidance(stage: string, canBackUp: boolean): string {
  return canBackUp
    ? `If you need it, export it with \`tarlane backup --stage ${stage} --export-d1\` or from the Cloudflare dashboard.`
    : 'If you need it, export it from the Cloudflare dashboard.';
}

/**
 * Refuses a deletion that would lose data the operator didn't agree to lose.
 *
 * Objects in the bucket always block it: Cloudflare refuses to delete a bucket that isn't empty,
 * and the database could be gone by then.
 */
const assertStorageDeletable = Effect.fnUntraced(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly stage: string;
  readonly storage: StageStorage;
  readonly deleteData: boolean;
  readonly canBackUp: boolean;
}): Effect.fn.Return<void, CliOperatorError, CloudflareOps> {
  const { target, stage, storage } = params;
  const cfOps = yield* CloudflareOps;
  const { databaseRows, nonEmptyBuckets } = yield* cfOps.inspectStorageContents({
    target,
    databaseIds: storage.databaseIds,
    bucketNames: storage.bucketNames,
  });
  if (nonEmptyBuckets.length > 0) {
    return yield* new CliOperatorError({
      reason: 'safety_blocked',
      message: `R2 bucket "${nonEmptyBuckets.join('", "')}" of stage "${stage}" still holds objects. Nothing was deleted.`,
      guidance:
        'Copy the packages and images you need, empty the bucket in the Cloudflare dashboard, ' +
        'then retry.',
    });
  }

  if (params.deleteData) {
    return undefined;
  }

  const problems: Array<string> = [];
  const guidance: Array<string> = [];
  if (databaseRows.length > 0) {
    const rows = databaseRows.map(({ table, count }) => `${table}: ${count}`).join(', ');
    problems.push(`The D1 database of stage "${stage}" holds data (${rows}).`);
    guidance.push(exportGuidance(stage, params.canBackUp));
  }

  if (storage.unidentified.length > 0) {
    problems.push(
      `The saved state of stage "${stage}" doesn't identify its ${storage.unidentified.join(' and ')}, so the contents can't be checked.`,
    );
    guidance.push('Check the unidentified storage in the Cloudflare dashboard.');
  }

  if (problems.length > 0) {
    return yield* new CliOperatorError({
      reason: 'safety_blocked',
      message: `${problems.join(' ')} Nothing was deleted.`,
      guidance: `${guidance.join(' ')} If you need none of it, run the command again with \`--delete-data\`.`,
    });
  }

  return undefined;
});

/**
 * Requires the operator to repeat the stage name, through `--confirm` or at the prompt.
 */
const confirmStageName = Effect.fnUntraced(function* (
  stage: string,
  confirm: string | undefined,
  interactive: boolean,
): Effect.fn.Return<void, CliOperatorError, OperatorConsole> {
  const console = yield* OperatorConsole;
  if (confirm === undefined && !interactive) {
    return yield* new CliOperatorError({
      reason: 'validation_failed',
      message: `Deleting stage "${stage}" needs a confirmation.`,
      guidance: `Pass \`--confirm ${stage}\` to delete it without a prompt.`,
    });
  }

  const typed =
    confirm ??
    (yield* console.promptText({
      message: `This can't be undone. Type the stage name (${stage}) to delete it`,
    }));
  if (typed.trim() !== stage) {
    return yield* new CliOperatorError({
      reason: 'cancelled',
      message: `The confirmation doesn't match stage "${stage}". Nothing was deleted.`,
    });
  }

  return undefined;
});

/**
 * Executes `tarlane destroy`: deletes the Workers, database, bucket and secrets of one stage.
 *
 * It works from the saved state, so it also removes a stage whose first install failed. Prints the
 * plan first and deletes nothing until the storage check passes and the stage name is repeated.
 */
export const runDestroy = Effect.fn('Cli.runDestroy')(function* (
  options: DestroyCommandOptions,
): Effect.fn.Return<
  { readonly destroyed: boolean },
  CliOperatorError,
  CloudflareAuth | CloudflareOps | DeploymentEngine | OperatorConsole
> {
  const stage = yield* validateStageName(options.stage);
  const auth = yield* CloudflareAuth;
  const engine = yield* DeploymentEngine;
  const console = yield* OperatorConsole;
  const interactive = options.nonInteractive !== true && (yield* console.isInteractive);
  const target = yield* auth.resolveTarget({
    requestedAccountId: options.account,
    profile: options.profile,
    interactive,
  });
  const inspected = yield* engine.inspectStage({ target, stage });
  if (inspected.kind === 'not_installed') {
    return yield* new CliOperatorError({
      reason: 'state_not_found',
      message: `Stage "${stage}" has no resources in Cloudflare account ${target.accountId}.`,
      guidance: 'Check --stage, --account and --profile.',
    });
  }

  yield* console.writeOut(`Cloudflare account: ${target.accountId}`);
  yield* console.writeOut(`Stage to delete:    ${stage}`);

  const canBackUp = readableRecord(inspected) !== undefined;
  const { destroyed } = yield* engine.planAndDestroy({
    target,
    stage,
    expectedStateFingerprint: inspected.stateFingerprint,
    review: Effect.fnUntraced(function* (plan, storage) {
      for (const line of formatPlanSummaryLines(plan)) {
        yield* console.writeOut(line);
      }

      const check = assertStorageDeletable({
        target,
        stage,
        storage,
        deleteData: options.deleteData === true,
        canBackUp,
      });
      yield* check;
      if (storage.unidentified.includes('R2 bucket')) {
        yield* console.writeOut(
          "Warning: the saved state doesn't identify the R2 bucket, so it wasn't checked. If it holds " +
            'objects, deleting it fails after the database may already be gone. Check it in the ' +
            'Cloudflare dashboard first.',
        );
      }

      if (options.dryRun === true) {
        yield* console.writeOut('Dry run: nothing was deleted.');
        return false;
      }

      yield* confirmStageName(stage, options.confirm, interactive);
      // The registries kept accepting pushes while the prompt was open.
      yield* check;
      return true;
    }),
  });
  if (destroyed) {
    yield* console.writeOut(`Deleted stage "${stage}".`);
  }

  return { destroyed };
});
