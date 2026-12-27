import { Effect } from 'effect';

import type { BackupRecord } from '../schemas.ts';
import type { CloudflareOps } from '../services/cloudflare-ops.ts';
import type { LocalFileStore } from '../services/local-files.ts';

import { CliOperatorError } from '../errors.ts';
import { CloudflareAuth } from '../services/auth.ts';
import { OperatorConsole } from '../services/console.ts';
import { DeploymentEngine } from '../services/engine.ts';
import { captureRecoveryRecord, formatPartialInventory } from './recovery-record.ts';
import { validateStageName } from './shared.ts';
import { incompleteStageGuidance, readableRecord } from './stage-guidance.ts';

/**
 * Options for the `tarlane backup` command.
 */
export interface BackupCommandOptions {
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
   * Optional explicit output file path (refuses to overwrite existing files).
   */
  readonly out?: string | undefined;

  /**
   * Also capture a durable D1 SQL dump alongside the Time Travel checkpoint record.
   */
  readonly exportD1?: boolean | undefined;

  /**
   * Also capture a read-only R2 bucket object inventory alongside the recovery record.
   */
  readonly inventoryR2?: boolean | undefined;
}

/**
 * Executes `tarlane backup`.
 *
 * Creates a private (`0o600`), overwrite-protected recovery record containing the D1 Time Travel
 * bookmark, release version, resource IDs, applied migration history, and all three active Worker
 * version IDs. Optionally exports durable D1 SQL and inventories R2 separately while documenting
 * explicit recovery limitations.
 */
export const runBackup = Effect.fn('Cli.runBackup')(function* (
  options: BackupCommandOptions,
): Effect.fn.Return<
  { readonly path: string; readonly backup: BackupRecord },
  CliOperatorError,
  CloudflareAuth | CloudflareOps | DeploymentEngine | LocalFileStore | OperatorConsole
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
  const record = readableRecord(inspected);
  if (record === undefined) {
    return yield* new CliOperatorError({
      reason: inspected.kind === 'not_installed' ? 'state_not_found' : 'state_error',
      message: `Cannot capture backup for stage "${stage}": current state is "${inspected.kind}".`,
      guidance:
        inspected.kind === 'incomplete'
          ? incompleteStageGuidance(stage, inspected)
          : 'Ensure the stage is deployed and inspectable with `tarlane status` before backing up.',
    });
  }

  if (record.accountId.toLowerCase() !== target.accountId.toLowerCase()) {
    return yield* new CliOperatorError({
      reason: 'account_mismatch',
      message: `Stage "${stage}" belongs to account "${record.accountId}", not "${target.accountId}".`,
    });
  }

  if (record.stage !== stage) {
    return yield* new CliOperatorError({
      reason: 'invalid_target',
      message: `Persisted deployment record belongs to stage "${record.stage}", not "${stage}".`,
    });
  }

  const captured = yield* captureRecoveryRecord({
    target,
    record,
    kind: 'backup',
    outPath: options.out,
    exportD1: options.exportD1,
    inventoryR2: options.inventoryR2,
  });
  yield* console.writeOut(`Saved Tarlane recovery record (0600): ${captured.path}`);
  yield* console.writeOut(
    `  Stage: ${captured.backup.stage} | Release: ${captured.backup.releaseVersion} | Account: ${captured.backup.accountId}`,
  );
  yield* console.writeOut(
    `  D1 Time Travel bookmark (time-limited checkpoint): ${captured.backup.d1Bookmark.bookmark}`,
  );
  const { npm = 'missing', docker = 'missing', web = 'missing' } = captured.backup.workerVersions;
  yield* console.writeOut(`  Active Worker versions: npm=${npm}, docker=${docker}, web=${web}`);
  if (captured.backup.d1Export !== undefined) {
    yield* console.writeOut(
      `  Durable D1 SQL export: ${captured.backup.d1Export.file} (${captured.backup.d1Export.bytes} bytes, sha256=${captured.backup.d1Export.sha256.slice(0, 12)}...)`,
    );
  } else {
    yield* console.writeOut(
      '  Durable D1 SQL export: not requested (re-run with --export-d1 for a durable SQL dump).',
    );
  }

  if (captured.backup.r2Inventory !== undefined) {
    const inventory = captured.backup.r2Inventory;
    yield* console.writeOut(
      inventory.truncated
        ? `  WARNING: ${formatPartialInventory(inventory)}`
        : `  R2 inventory (${inventory.bucketName}): ${inventory.objectCount} object(s), ${inventory.totalBytes} bytes (complete listing)`,
    );
  } else {
    yield* console.writeOut(
      '  R2 inventory: not requested (re-run with --inventory-r2 and protect/replicate your R2 bucket separately).',
    );
  }

  yield* console.writeOut(
    '  IMPORTANT: A D1 Time Travel bookmark is time-limited and does NOT back up R2 objects or Worker secrets.',
  );

  return captured;
});
