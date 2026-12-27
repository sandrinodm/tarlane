import { Effect } from 'effect';

import type {
  AppliedMigrationRecord,
  DeploymentRecord,
  ManifestMigration,
  ReleaseManifest,
} from '../schemas.ts';
import type { VersionTransition } from './semver.ts';

import { CliOperatorError } from '../errors.ts';
import { compareSemVer } from './semver.ts';

/**
 * Risk classification for applying pending schema migrations during an upgrade.
 */
export type MigrationUpgradeRisk = 'none' | 'additive' | 'breaking_maintenance_required';

/**
 * Result of verifying an installed migration sequence against the packaged release manifest.
 */
export interface MigrationUpgradeAnalysis {
  /**
   * Migrations already present on the target stage (validated as a prefix of the release).
   */
  readonly applied: ReadonlyArray<AppliedMigrationRecord>;

  /**
   * Ordered pending migrations that the target release will apply.
   */
  readonly pending: ReadonlyArray<ManifestMigration>;

  /**
   * Pending migrations marked unsafe for earlier Worker code.
   */
  readonly breakingPending: ReadonlyArray<ManifestMigration>;

  /**
   * Overall schema risk level for this upgrade.
   */
  readonly risk: MigrationUpgradeRisk;

  /**
   * Human-readable guidance when breaking migrations require maintenance acknowledgement.
   */
  readonly maintenanceNotice: string | undefined;
}

/**
 * Migration progress that Alchemy persisted on the stage's D1 resource row. It is committed before
 * the stack output, so it survives a run that fails after its migrations were applied.
 */
export interface MigrationStateEvidence {
  /**
   * D1 database UUID the persisted hashes belong to.
   */
  readonly databaseId: string;

  /**
   * Cloudflare account owning that database.
   */
  readonly accountId: string;

  /**
   * `settled` once the D1 resource finished applying its migrations. `updating` while a run was
   * still applying them, in which case the hashes describe the state before that run.
   */
  readonly phase: 'settled' | 'updating';

  /**
   * Applied migration filenames mapped to the SHA-256 digest of their SQL.
   */
  readonly migrationHashes: Readonly<Record<string, string>>;
}

/**
 * Returns `true` when two migration entries share the same name and SHA-256 digest.
 */
export function migrationsEqual(
  left: AppliedMigrationRecord | undefined,
  right: AppliedMigrationRecord | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.name === right.name &&
    left.sha256.toLowerCase() === right.sha256.toLowerCase()
  );
}

/**
 * Returns `true` when `prefix` equals the first entries of `full`, in the same order.
 */
function isMigrationPrefix(
  prefix: ReadonlyArray<AppliedMigrationRecord>,
  full: ReadonlyArray<AppliedMigrationRecord>,
): boolean {
  return (
    prefix.length <= full.length &&
    prefix.every((entry, index) => migrationsEqual(entry, full[index]))
  );
}

/**
 * Finds the migrations an interrupted forward run of this release applied to D1 before the stage
 * record could be saved. Returns `undefined` unless every source agrees:
 *
 * - The live history extends the recorded history and is itself a prefix of the packaged release,
 *   with the same names, digests and order.
 * - Alchemy's persisted D1 row describes the same database and account as the record.
 * - That row either finished with exactly the live migrations, or was still updating from a point
 *   between the recorded and the live history.
 */
export function findInterruptedMigrationProgress(params: {
  readonly record: DeploymentRecord;
  readonly liveMigrations: ReadonlyArray<AppliedMigrationRecord>;
  readonly releaseMigrations: ReadonlyArray<ManifestMigration>;
  readonly evidence: MigrationStateEvidence | undefined;
}): ReadonlyArray<AppliedMigrationRecord> | undefined {
  const { record, liveMigrations, releaseMigrations, evidence } = params;
  if (
    evidence === undefined ||
    evidence.databaseId !== record.resources.databaseId ||
    evidence.accountId.toLowerCase() !== record.accountId.toLowerCase()
  ) {
    return undefined;
  }

  const recordedCount = record.migrations.length;
  if (
    liveMigrations.length <= recordedCount ||
    !isMigrationPrefix(record.migrations, liveMigrations) ||
    !isMigrationPrefix(liveMigrations, releaseMigrations)
  ) {
    return undefined;
  }

  const persistedCount = Object.keys(evidence.migrationHashes).length;
  const persistedMatchesLive = liveMigrations
    .slice(0, persistedCount)
    .every(
      (entry) => evidence.migrationHashes[entry.name]?.toLowerCase() === entry.sha256.toLowerCase(),
    );
  const persistedCountIsPlausible =
    evidence.phase === 'settled'
      ? persistedCount === liveMigrations.length
      : persistedCount >= recordedCount && persistedCount <= liveMigrations.length;
  return persistedMatchesLive && persistedCountIsPlausible
    ? liveMigrations.slice(recordedCount)
    : undefined;
}

/**
 * Operator recovery guidance printed whenever automatic rollback is refused.
 */
const FORWARD_REPAIR_GUIDANCE =
  'Prefer repairing forward with a patched release rather than rolling back across an ' +
  'incompatible schema change. If manual database recovery is unavoidable: (1) stop writes, ' +
  '(2) rewind D1 explicitly using the Time Travel bookmark or restore the durable D1 SQL ' +
  'export, (3) understand that rewinding D1 loses all intervening writes since the bookmark, ' +
  'and (4) reconcile orphaned or missing R2 blobs and scheduled maintenance jobs before ' +
  're-enabling traffic.';

/**
 * Historical Tarlane D1 migrations that drop or rebuild tables and are unsafe for older Workers.
 */
export const KNOWN_BREAKING_MIGRATIONS: ReadonlySet<string> = new Set([
  '20261004120000_npm_registry_compat.sql',
  '20261027100000_oidc_login_providers.sql',
  '20261028100000_workloads.sql',
  '20261111100000_docker_review_fixes.sql',
]);

/**
 * Determines the migration risk classification from pending and breaking migration counts.
 */
function classifyMigrationRisk(pendingCount: number, breakingCount: number): MigrationUpgradeRisk {
  if (pendingCount === 0) {
    return 'none';
  }

  return breakingCount > 0 ? 'breaking_maintenance_required' : 'additive';
}

/**
 * Verifies that `installed` is an exact, unmodified prefix of `releaseMigrations` and computes
 * pending and breaking migrations.
 */
export const analyzeMigrationUpgrade = Effect.fn('Cli.analyzeMigrationUpgrade')(function* (
  installed: ReadonlyArray<AppliedMigrationRecord>,
  releaseMigrations: ReadonlyArray<ManifestMigration>,
): Effect.fn.Return<MigrationUpgradeAnalysis, CliOperatorError> {
  if (installed.length > releaseMigrations.length) {
    const extra = installed.slice(releaseMigrations.length).map((entry) => entry.name);
    return yield* new CliOperatorError({
      reason: 'upgrade_blocked',
      message:
        `Installed database has ${installed.length} applied migrations, which is ahead of this ` +
        `release (${releaseMigrations.length}): ${extra.join(', ')}.`,
      guidance:
        'Use the newer @tarlane/cli release that matches or succeeds the installed schema, or ' +
        'run `rollback` with a verified recovery record if rolling back a compatible release.',
    });
  }

  for (let index = 0; index < installed.length; index += 1) {
    const applied = installed[index];
    const expected = releaseMigrations[index];
    if (applied === undefined || expected === undefined) {
      continue;
    }

    if (applied.name !== expected.name) {
      return yield* new CliOperatorError({
        reason: 'upgrade_blocked',
        message:
          `Applied migration #${index + 1} is "${applied.name}", but this release expects ` +
          `"${expected.name}".`,
        guidance:
          'Migration history must be a linear, unmodified prefix of the target release. Refusing ' +
          'to continue against diverged schema history.',
      });
    }

    if (applied.sha256 !== expected.sha256) {
      return yield* new CliOperatorError({
        reason: 'upgrade_blocked',
        message:
          `Applied migration "${applied.name}" digest (${applied.sha256.slice(0, 12)}) does not ` +
          `match the packaged release digest (${expected.sha256.slice(0, 12)}).`,
        guidance:
          'An applied migration was rewritten or tampered with. Do not force-apply; inspect D1 ' +
          'migration history and verify package integrity before proceeding.',
      });
    }
  }

  const pending = releaseMigrations.slice(installed.length);
  const breakingPending = pending.filter((entry) => entry.breakingForOlderCode);
  const risk = classifyMigrationRisk(pending.length, breakingPending.length);

  const maintenanceNotice =
    breakingPending.length === 0
      ? undefined
      : `Pending breaking schema migration(s) (${breakingPending.map((m) => m.name).join(', ')}) ` +
        'drop or rebuild tables used by older Worker code. Live traffic during the migration ' +
        'window can fail and automatic code-only rollback will be unavailable afterward. Quiesce ' +
        'writes (maintenance window), capture a backup/D1 export first, and pass ' +
        '--acknowledge-maintenance to confirm.';
  return {
    applied: installed,
    pending,
    breakingPending,
    risk,
    maintenanceNotice,
  };
});

/**
 * Evaluates whether upgrading from `installedVersion` to `manifest.releaseVersion` is allowed.
 */
export const evaluateUpgradeEligibility = Effect.fn('Cli.evaluateUpgradeEligibility')(function* (
  installedVersion: string,
  manifest: ReleaseManifest,
): Effect.fn.Return<
  { readonly transition: VersionTransition; readonly compatible: boolean },
  CliOperatorError
> {
  const order = yield* compareSemVer(installedVersion, manifest.releaseVersion);
  if (order > 0) {
    return yield* new CliOperatorError({
      reason: 'downgrade_blocked',
      message:
        `Packaged release ${manifest.releaseVersion} is older than installed release ` +
        `${installedVersion}.`,
      guidance:
        `Downgrades must go through rollback checks: run ` +
        `"npx @tarlane/cli@${manifest.releaseVersion} rollback --record <backup.json>".`,
    });
  }

  const minCheck = yield* compareSemVer(installedVersion, manifest.minimumCompatibleVersion);
  if (minCheck < 0) {
    return yield* new CliOperatorError({
      reason: 'upgrade_blocked',
      message:
        `Installed release ${installedVersion} is below minimum compatible version ` +
        `${manifest.minimumCompatibleVersion} for release ${manifest.releaseVersion}.`,
      guidance:
        `Upgrade to an intermediate release (${manifest.minimumCompatibleVersion}) first before ` +
        `upgrading to ${manifest.releaseVersion}.`,
    });
  }

  return {
    transition: order === 0 ? 'same' : 'upgrade',
    compatible: true,
  };
});

/**
 * Verifies two ordered migration lists share an identical prefix of length `expected.length`.
 */
const assertMigrationPrefixMatches = Effect.fnUntraced(function* (
  actual: ReadonlyArray<AppliedMigrationRecord>,
  expected: ReadonlyArray<ManifestMigration>,
  label: string,
  targetVersion: string,
) {
  for (let index = 0; index < expected.length; index += 1) {
    const cur = actual[index];
    const tgt = expected[index];
    if (
      cur === undefined ||
      tgt === undefined ||
      cur.name !== tgt.name ||
      cur.sha256 !== tgt.sha256
    ) {
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message:
          `${label} migration #${index + 1} (${cur?.name ?? 'missing'}) does not match ` +
          `target release ${targetVersion} (${tgt?.name ?? 'missing'}).`,
        guidance: FORWARD_REPAIR_GUIDANCE,
      });
    }
  }

  return undefined;
});

/**
 * Evaluates whether rolling back from the currently installed deployment to the target packaged
 * release is schema-safe.
 */
export const evaluateRollbackCompatibility = Effect.fn('Cli.evaluateRollbackCompatibility')(
  function* (params: {
    readonly currentReleaseVersion: string;
    readonly currentMigrations: ReadonlyArray<AppliedMigrationRecord>;
    readonly targetManifest: ReleaseManifest;
    readonly recordReleaseVersion: string;
    readonly recordMigrations: ReadonlyArray<AppliedMigrationRecord>;
    readonly knownBreakingMigrations?: ReadonlySet<string> | undefined;
  }): Effect.fn.Return<
    {
      readonly safeForCodeRollback: true;
      readonly crossedAdditiveMigrations: ReadonlyArray<string>;
    },
    CliOperatorError
  > {
    const targetVersion = params.targetManifest.releaseVersion;
    const targetMatchesRecord = yield* compareSemVer(targetVersion, params.recordReleaseVersion);
    if (targetMatchesRecord !== 0) {
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message:
          `Recovery record targets release ${params.recordReleaseVersion}, but this CLI is ` +
          `packaged for release ${targetVersion}.`,
        guidance: `Invoke the exact packaged release: npx @tarlane/cli@${params.recordReleaseVersion} rollback --record <path>.`,
      });
    }

    const versionOrder = yield* compareSemVer(targetVersion, params.currentReleaseVersion);
    if (versionOrder > 0) {
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message:
          `Target release ${targetVersion} is newer than currently installed release ` +
          `${params.currentReleaseVersion}.`,
        guidance: 'Use `tarlane upgrade` to move forward to a newer release.',
      });
    }

    if (params.recordMigrations.length !== params.targetManifest.migrations.length) {
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message:
          `Recovery record migration count (${params.recordMigrations.length}) does not match ` +
          `target release ${targetVersion} (${params.targetManifest.migrations.length}).`,
        guidance: FORWARD_REPAIR_GUIDANCE,
      });
    }

    yield* assertMigrationPrefixMatches(
      params.recordMigrations,
      params.targetManifest.migrations,
      'Recovery record',
      targetVersion,
    );

    if (params.currentMigrations.length < params.targetManifest.migrations.length) {
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message:
          `Live database has fewer applied migrations (${params.currentMigrations.length}) than ` +
          `target release ${targetVersion} (${params.targetManifest.migrations.length}).`,
        guidance: FORWARD_REPAIR_GUIDANCE,
      });
    }

    yield* assertMigrationPrefixMatches(
      params.currentMigrations,
      params.targetManifest.migrations,
      'Live database',
      targetVersion,
    );

    const crossed = params.currentMigrations.slice(params.targetManifest.migrations.length);
    if (crossed.length > 0) {
      const knownBreaking = params.knownBreakingMigrations ?? KNOWN_BREAKING_MIGRATIONS;
      const breakingNames = crossed.map((e) => e.name).filter((name) => knownBreaking.has(name));
      const detail =
        breakingNames.length > 0
          ? `Crossed incompatible schema migration(s): ${breakingNames.join(', ')}.`
          : `Database has newer migration(s) unknown to release ${targetVersion}: ` +
            `${crossed.map((e) => e.name).join(', ')}. Compatibility with older Worker code cannot be proven.`;
      return yield* new CliOperatorError({
        reason: 'rollback_blocked',
        message: `Refusing rollback to ${targetVersion}: ${detail}`,
        guidance: FORWARD_REPAIR_GUIDANCE,
      });
    }

    return { safeForCodeRollback: true, crossedAdditiveMigrations: [] };
  },
);
