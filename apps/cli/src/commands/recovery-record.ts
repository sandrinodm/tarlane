import { DateTime, Effect } from 'effect';

import type { AppliedMigrationRecord, BackupRecord, DeploymentRecord } from '../schemas.ts';
import type { ResolvedCloudflareTarget } from '../services/auth.ts';

import { CliOperatorError } from '../errors.ts';
import { encodeJsonPretty } from '../json.ts';
import { migrationsEqual } from '../policy/migrations.ts';
import { BACKUP_RECORD_SCHEMA_VERSION } from '../schemas.ts';
import { CloudflareOps, DEFAULT_MAX_R2_INVENTORY_PAGES } from '../services/cloudflare-ops.ts';
import { OperatorConsole } from '../services/console.ts';
import { LocalFileStore } from '../services/local-files.ts';

/**
 * Standard recovery limitations embedded in every checkpoint and backup record.
 */
const RECOVERY_LIMITATIONS: ReadonlyArray<string> = [
  'The D1 Time Travel bookmark is time-limited (Cloudflare retention window, typically up to 30 days) and is NOT a durable archival backup.',
  'The D1 Time Travel bookmark does NOT back up R2 objects (npm tarballs, OCI blobs) or Worker secrets.',
  'Use --export-d1 for a durable SQL dump, protect or replicate your R2 bucket separately, and retain operator-supplied secrets in an external secret manager.',
  'Rewinding D1 discards all database writes after the bookmark and must be reconciled with R2 contents and scheduled maintenance jobs.',
];

/**
 * Limitation saved when D1 does not match the deployment record it was backed up under.
 */
const MIGRATION_DRIFT_LIMITATION =
  'When this record was captured, the migrations applied to D1 differed from the deployment ' +
  'record of the stage. The migrations listed here are the ones applied to D1.';

/**
 * Formats an ISO timestamp into a filename-safe compact UTC stamp (`20261227T070000Z`).
 */
function compactTimestamp(iso: string): string {
  return iso.replaceAll(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
}

/**
 * Destination files of one recovery record.
 */
interface RecoveryFilePaths {
  /**
   * Recovery record JSON, written last.
   */
  readonly record: string;

  /**
   * Durable D1 SQL export.
   */
  readonly d1Sql: string;

  /**
   * R2 object inventory JSON.
   */
  readonly r2Inventory: string;
}

/**
 * Derives the recovery record path and the paths of its optional sidecar files.
 */
function recoveryFilePaths(recordPath: string): RecoveryFilePaths {
  const prefix = recordPath.endsWith('.json') ? recordPath.slice(0, -5) : recordPath;
  return {
    record: recordPath,
    d1Sql: `${prefix}.d1.sql`,
    r2Inventory: `${prefix}.r2-inventory.json`,
  };
}

/**
 * Describes an R2 inventory that stopped before the end of the bucket.
 */
export function formatPartialInventory(inventory: {
  readonly bucketName: string;
  readonly objectCount: number;
  readonly totalBytes: number;
}): string {
  return (
    `R2 inventory of ${inventory.bucketName} is PARTIAL: listing stopped at the ` +
    `${DEFAULT_MAX_R2_INVENTORY_PAGES}-page limit after ${inventory.objectCount} object(s) ` +
    `(${inventory.totalBytes} bytes). The bucket holds more objects that are not listed.`
  );
}

/**
 * Names the files a failed backup already saved, so the operator can keep them or clean them up.
 */
function withSavedFiles(error: CliOperatorError, savedPaths: ReadonlyArray<string>) {
  if (savedPaths.length === 0) {
    return error;
  }

  const originalGuidance = error.guidance === undefined ? '' : `${error.guidance} `;
  return new CliOperatorError({
    reason: error.reason,
    message: `${error.message} The recovery record was NOT saved.`,
    guidance:
      `${originalGuidance}Already saved and kept: ${savedPaths.join(', ')}. ` +
      'Existing files are never overwritten, so retry with a new output path, or delete these ' +
      'files first if you do not need them.',
    exitCode: error.exitCode,
  });
}

/**
 * Exports D1 SQL and/or inventories R2 objects when explicitly requested for a durable backup.
 * Every written path is added to `savedPaths`.
 */
const captureOptionalBackupArtifacts = Effect.fnUntraced(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly record: DeploymentRecord;
  readonly paths: RecoveryFilePaths;
  readonly savedPaths: Array<string>;
  readonly exportD1?: boolean | undefined;
  readonly inventoryR2?: boolean | undefined;
}) {
  const cfOps = yield* CloudflareOps;
  const files = yield* LocalFileStore;

  let d1Export: BackupRecord['d1Export'];
  if (params.exportD1) {
    const exported = yield* cfOps.exportD1Sql({
      target: params.target,
      databaseId: params.record.resources.databaseId,
    });
    const writtenSqlPath = yield* files.writePrivateFileExclusive(
      params.paths.d1Sql,
      exported.bytes,
    );
    params.savedPaths.push(writtenSqlPath);
    d1Export = {
      file: writtenSqlPath,
      sha256: exported.sha256,
      bytes: exported.bytes.byteLength,
    };
  }

  let r2Inventory: BackupRecord['r2Inventory'];
  if (params.inventoryR2) {
    const inventory = yield* cfOps.inventoryR2Bucket({
      target: params.target,
      bucketName: params.record.resources.bucketName,
    });
    const inventoryJson = yield* encodeJsonPretty(inventory);
    const writtenInvPath = yield* files.writePrivateFileExclusive(
      params.paths.r2Inventory,
      `${inventoryJson}\n`,
    );
    params.savedPaths.push(writtenInvPath);
    r2Inventory = {
      bucketName: inventory.bucketName,
      objectCount: inventory.objectCount,
      totalBytes: inventory.totalBytes,
      truncated: inventory.truncated,
      inventoryFile: writtenInvPath,
    };
  }

  return { d1Export, r2Inventory };
});

/**
 * Returns `true` when live and recorded migration histories are identical.
 */
function sameMigrationHistory(
  live: ReadonlyArray<AppliedMigrationRecord>,
  recorded: ReadonlyArray<AppliedMigrationRecord>,
): boolean {
  return (
    live.length === recorded.length &&
    live.every((entry, index) => migrationsEqual(entry, recorded[index]))
  );
}

/**
 * Reads the applied migrations, a D1 bookmark and the active Worker versions of a stage.
 */
const readLiveRecoveryState = Effect.fnUntraced(function* (
  target: ResolvedCloudflareTarget,
  record: DeploymentRecord,
) {
  const cfOps = yield* CloudflareOps;
  const { resources } = record;
  const [migrations, bookmark, workerVersions] = yield* Effect.all(
    [
      cfOps.listAppliedMigrations({ target, databaseId: resources.databaseId }),
      cfOps.captureD1Bookmark({ target, databaseId: resources.databaseId }),
      cfOps.getWorkerActiveVersions({
        target,
        workerNames: {
          npm: resources.npmWorkerName,
          docker: resources.dockerWorkerName,
          web: resources.webWorkerName,
        },
      }),
    ],
    { concurrency: 3 },
  );
  return { migrations, bookmark, workerVersions };
});

/**
 * Captures a complete recovery record (`backup` or pre-change `checkpoint`) writing private
 * (`0o600`), overwrite-protected files. The migration list is read from D1, not copied from the
 * deployment record.
 */
export const captureRecoveryRecord = Effect.fn('Cli.captureRecoveryRecord')(function* (params: {
  readonly target: ResolvedCloudflareTarget;
  readonly record: DeploymentRecord;
  readonly kind: 'backup' | 'checkpoint';
  readonly outPath?: string | undefined;
  readonly exportD1?: boolean | undefined;
  readonly inventoryR2?: boolean | undefined;
}): Effect.fn.Return<
  { readonly path: string; readonly backup: BackupRecord },
  CliOperatorError,
  CloudflareOps | LocalFileStore | OperatorConsole
> {
  const files = yield* LocalFileStore;
  const console = yield* OperatorConsole;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const stamp = compactTimestamp(createdAt);
  const paths = recoveryFilePaths(
    params.outPath ??
      `tarlane-${params.kind}-${params.record.stage}-${params.record.releaseVersion}-${stamp}.json`,
  );
  yield* files.assertPathsUnused([
    paths.record,
    ...(params.exportD1 ? [paths.d1Sql] : []),
    ...(params.inventoryR2 ? [paths.r2Inventory] : []),
  ]);

  const { migrations, bookmark, workerVersions } = yield* readLiveRecoveryState(
    params.target,
    params.record,
  );
  const migrationsDrifted = !sameMigrationHistory(migrations, params.record.migrations);
  if (migrationsDrifted) {
    yield* console.writeOut(
      `Warning: D1 has ${migrations.length} applied migration(s) that do not match the ` +
        `${params.record.migrations.length} in the deployment record of stage "${params.record.stage}". ` +
        'The recovery record lists the migrations applied to D1.',
    );
  }

  const savedPaths: Array<string> = [];
  const { d1Export, r2Inventory } = yield* captureOptionalBackupArtifacts({
    target: params.target,
    record: params.record,
    paths,
    savedPaths,
    exportD1: params.exportD1,
    inventoryR2: params.inventoryR2,
  }).pipe(Effect.mapError((error) => withSavedFiles(error, savedPaths)));
  const { resources } = params.record;
  const backup: BackupRecord = {
    schemaVersion: BACKUP_RECORD_SCHEMA_VERSION,
    kind: params.kind,
    createdAt,
    accountId: params.target.accountId,
    stackName: 'Tarlane',
    stage: params.record.stage,
    releaseVersion: params.record.releaseVersion,
    resources: {
      databaseId: resources.databaseId,
      databaseName: resources.databaseName,
      bucketName: resources.bucketName,
      downloadsDataset: resources.downloadsDataset,
      npmWorkerName: resources.npmWorkerName,
      dockerWorkerName: resources.dockerWorkerName,
      webWorkerName: resources.webWorkerName,
    },
    workerVersions,
    d1Bookmark: {
      bookmark: bookmark.bookmark,
      capturedAt: bookmark.capturedAt,
      retentionNotice:
        'D1 Time Travel bookmark expires per Cloudflare retention policy and does not include R2 objects or Worker secrets.',
    },
    migrations,
    limitations: [
      ...RECOVERY_LIMITATIONS,
      ...(migrationsDrifted ? [MIGRATION_DRIFT_LIMITATION] : []),
      ...(r2Inventory?.truncated === true ? [formatPartialInventory(r2Inventory)] : []),
    ],
    d1Export,
    r2Inventory,
  };
  const backupJson = yield* encodeJsonPretty(backup);
  const writtenPath = yield* files
    .writePrivateFileExclusive(paths.record, `${backupJson}\n`)
    .pipe(Effect.mapError((error) => withSavedFiles(error, savedPaths)));
  return { path: writtenPath, backup };
});
