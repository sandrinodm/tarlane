import { Effect, Predicate, Schema } from 'effect';

import type { MigrationStateEvidence } from '../policy/migrations.ts';
import type { DeploymentRecord } from '../schemas.ts';

import { CliOperatorError } from '../errors.ts';
import { parseSemVerOption } from '../policy/semver.ts';
import { DEPLOYMENT_RECORD_SCHEMA_VERSION, DeploymentRecordSchema } from '../schemas.ts';
import { TARLANE_LOGICAL_IDS } from '../stack/stack.ts';
import { compareAscii, sha256Hex } from './release-verify.ts';

export { extractPlannedResourceEntries } from './engine-plan.ts';
export { findPersistedRecordMismatches, readStageStateFromStore } from './engine-store.ts';

/**
 * Expected logical resource IDs for a healthy, complete Tarlane stage.
 */
const REQUIRED_STAGE_RESOURCES: ReadonlyArray<string> = [
  TARLANE_LOGICAL_IDS.database,
  TARLANE_LOGICAL_IDS.bucket,
  TARLANE_LOGICAL_IDS.oidcReplayHashSecret,
  TARLANE_LOGICAL_IDS.sessionSecret,
  TARLANE_LOGICAL_IDS.npmRegistry,
  TARLANE_LOGICAL_IDS.dockerRegistry,
  TARLANE_LOGICAL_IDS.web,
];

/**
 * Minimal schema used to detect unsupported future `tarlane.schemaVersion` values.
 */
const SchemaVersionProbe = Schema.Struct({
  /**
   * Deployment record schema version number.
   */
  schemaVersion: Schema.Number,
});

/**
 * Attributes Alchemy persists on a D1 database row after reconciling its migrations.
 */
const DatabaseMigrationAttrsSchema = Schema.Struct({
  /**
   * D1 database UUID.
   */
  databaseId: Schema.NonEmptyString,

  /**
   * Cloudflare account owning the database.
   */
  accountId: Schema.NonEmptyString,

  /**
   * Applied migration filenames mapped to the SHA-256 digest of their SQL.
   */
  migrationsHashes: Schema.Record(Schema.String, Schema.String),
});

/**
 * Classified read-only inspection result for a Tarlane stage.
 */
export type StageInspectionResult =
  | {
      readonly kind: 'not_installed';
      readonly stateStoreExists: boolean;
      readonly stateFingerprint: string;
    }
  | {
      readonly kind: 'incomplete';
      readonly stateStoreExists: true;
      readonly presentResources: ReadonlyArray<string>;
      readonly missingResources: ReadonlyArray<string>;
      readonly detail: string;
      readonly stateFingerprint: string;
      readonly partialRecord?: DeploymentRecord | undefined;
      readonly unreadableRecord?: boolean | undefined;
      readonly migrationEvidence?: MigrationStateEvidence | undefined;
    }
  | {
      readonly kind: 'unsupported_manifest';
      readonly stateStoreExists: true;
      readonly stateFingerprint: string;
      readonly schemaVersion: number;
    }
  | {
      readonly kind: 'unknown_release';
      readonly stateStoreExists: true;
      readonly stateFingerprint: string;
      readonly releaseVersion: string;
    }
  | {
      readonly kind: 'installed';
      readonly stateStoreExists: true;
      readonly record: DeploymentRecord;
      readonly stateFingerprint: string;
      readonly migrationEvidence?: MigrationStateEvidence | undefined;
    };

/**
 * Minimal resource or action row inspected from Alchemy state storage.
 */
export interface PersistedResourceRow {
  /**
   * Fully qualified resource or action key.
   */
  readonly fqn: string;

  /**
   * Stable logical ID.
   */
  readonly logicalId: string;

  /**
   * Discriminator between Alchemy resources and stack actions (`SeedAdminUser`).
   */
  readonly kind?: 'resource' | 'action' | undefined;

  /**
   * Persisted reconciliation status (`created`/`updated` for resources, `ran` for actions).
   */
  readonly status?: string | undefined;

  /**
   * Stable resource instance identifier (changes only on replace).
   */
  readonly instanceId?: string | undefined;

  /**
   * Persisted resource attributes.
   */
  readonly attr?: unknown;

  /**
   * Attributes of older copies of the resource that an interrupted replacement left behind, newest
   * first. Deleting the resource deletes them too.
   */
  readonly replacedAttrs?: ReadonlyArray<unknown> | undefined;
}

/**
 * Snapshot of persisted stage output and resource/action rows read from an Alchemy `StateService`.
 */
export interface PersistedStageSnapshot {
  /**
   * Persisted stack output value (`undefined` when absent).
   */
  readonly output: unknown;

  /**
   * Persisted resource and action rows in the stage.
   */
  readonly resources: ReadonlyArray<PersistedResourceRow>;
}

/**
 * Safely reads a non-empty string property from an untyped object using `Predicate.hasProperty`.
 */
function readPropertyString(container: unknown, key: string): string | undefined {
  if (!Predicate.isObject(container) || !Predicate.hasProperty(container, key)) {
    return undefined;
  }

  const value = container[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Decodes the `tarlane` deployment record property from an Alchemy stack output payload.
 */
export function decodeTarlaneOutputRecord(
  output: unknown,
): Effect.Effect<DeploymentRecord, CliOperatorError> {
  const candidate =
    Predicate.isObject(output) && Predicate.hasProperty(output, 'tarlane')
      ? output.tarlane
      : undefined;
  return Schema.decodeUnknownEffect(DeploymentRecordSchema)(candidate).pipe(
    Effect.mapError(
      () =>
        new CliOperatorError({
          reason: 'state_error',
          message: 'Deployment completed, but persisted deployment metadata could not be decoded.',
        }),
    ),
  );
}

/**
 * Computes a deterministic state fingerprint from sorted canonical entries.
 */
function computeStateFingerprint(entries: ReadonlyArray<string>): string {
  const canonical = entries.toSorted(compareAscii).join('\n');
  return sha256Hex(new TextEncoder().encode(canonical)).slice(0, 24);
}

/**
 * Canonical fingerprint for an absent (`not_installed`) stage so absent-to-present concurrent races
 * are always detected.
 */
export const ABSENT_STAGE_FINGERPRINT = computeStateFingerprint(['stage:absent']);

/**
 * Produces a canonical non-secret digest of a persisted stack output value for fingerprinting.
 */
function digestNonSecretOutput(output: unknown): string {
  if (output === undefined) {
    return 'output:none';
  }

  if (Predicate.isObject(output) && Predicate.hasProperty(output, 'tarlane')) {
    const rawTarlane = output.tarlane;
    const decoded = Schema.decodeUnknownOption(DeploymentRecordSchema)(rawTarlane);
    if (decoded._tag === 'Some') {
      const encoded = Schema.encodeUnknownOption(Schema.fromJsonString(DeploymentRecordSchema))(
        decoded.value,
      );
      if (encoded._tag === 'Some') {
        const digest = sha256Hex(new TextEncoder().encode(encoded.value)).slice(0, 24);
        return `output:tarlane:${digest}`;
      }
    }

    const versionProbe = Schema.decodeUnknownOption(SchemaVersionProbe)(rawTarlane);
    return `output:tarlane-raw:${versionProbe._tag === 'Some' ? versionProbe.value.schemaVersion : 'invalid'}`;
  }

  return 'output:present';
}

/**
 * Extracts stable non-secret identity attributes from the attributes of a persisted resource.
 */
function summarizeAttrIdentity(attr: unknown): string {
  return [
    readPropertyString(attr, 'accountId') ?? '',
    readPropertyString(attr, 'databaseId') ?? '',
    readPropertyString(attr, 'databaseName') ?? '',
    readPropertyString(attr, 'bucketName') ?? '',
    readPropertyString(attr, 'dataset') ?? '',
    readPropertyString(attr, 'workerName') ?? '',
    readPropertyString(attr, 'versionId') ?? '',
    digestMigrationHashes(attr),
  ].join(',');
}

/**
 * Digests the migration hashes persisted on a D1 row, so a concurrent run that only advanced the
 * migrations still changes the stage fingerprint. Empty for rows without migrations.
 */
function digestMigrationHashes(attr: unknown): string {
  const decoded = Schema.decodeUnknownOption(DatabaseMigrationAttrsSchema)(attr);
  return decoded._tag === 'None'
    ? ''
    : computeStateFingerprint(
        Object.entries(decoded.value.migrationsHashes).map(([name, hash]) => `${name}:${hash}`),
      );
}

/**
 * Reads the migration progress Alchemy persisted for the stage database. Only rows that finished
 * reconciling or were interrupted while updating in place count as evidence.
 */
function readMigrationEvidence(
  resources: ReadonlyArray<PersistedResourceRow>,
): MigrationStateEvidence | undefined {
  const row = resources.find((entry) => entry.logicalId === TARLANE_LOGICAL_IDS.database);
  const settled = row?.status === 'created' || row?.status === 'updated';
  if (row === undefined || (!settled && row.status !== 'updating')) {
    return undefined;
  }

  const decoded = Schema.decodeUnknownOption(DatabaseMigrationAttrsSchema)(row.attr);
  return decoded._tag === 'None'
    ? undefined
    : {
        databaseId: decoded.value.databaseId,
        accountId: decoded.value.accountId,
        phase: settled ? 'settled' : 'updating',
        migrationHashes: decoded.value.migrationsHashes,
      };
}

/**
 * Computes the single canonical stage state fingerprint used identically by both `inspectStage` and
 * `planAndApply` (before review and immediately before apply).
 */
export function computeStageStateFingerprint(snapshot: PersistedStageSnapshot): string {
  if (snapshot.resources.length === 0 && snapshot.output === undefined) {
    return ABSENT_STAGE_FINGERPRINT;
  }

  const entries: Array<string> = ['stage:present', digestNonSecretOutput(snapshot.output)];
  for (const row of snapshot.resources) {
    entries.push(
      `row:${row.fqn}|${row.logicalId}|${row.kind ?? 'resource'}|${row.status ?? 'unknown'}|${row.instanceId ?? ''}|${summarizeAttrIdentity(row.attr)}`,
    );
    for (const attr of row.replacedAttrs ?? []) {
      entries.push(`replaced:${row.fqn}|${summarizeAttrIdentity(attr)}`);
    }
  }

  return computeStateFingerprint(entries);
}

/**
 * Returns `true` when a persisted Alchemy resource or action row is in a finalized,
 * non-transitional lifecycle state.
 */
function isStablePersistedRow(row: PersistedResourceRow): boolean {
  if (row.status === undefined) {
    return true;
  }

  if (row.kind === 'action') {
    return row.status === 'ran';
  }

  return row.status === 'created' || row.status === 'updated';
}

/**
 * Classifies a stage that already carries a `tarlane` output property.
 */
function classifyManagedOutput(params: {
  readonly rawTarlane: unknown;
  readonly presentIds: ReadonlyArray<string>;
  readonly missingIds: ReadonlyArray<string>;
  readonly unstableRows: ReadonlyArray<PersistedResourceRow>;
  readonly fingerprint: string;
  readonly migrationEvidence: MigrationStateEvidence | undefined;
}): StageInspectionResult {
  const versionProbe = Schema.decodeUnknownOption(SchemaVersionProbe)(params.rawTarlane);
  if (
    versionProbe._tag === 'Some' &&
    versionProbe.value.schemaVersion !== DEPLOYMENT_RECORD_SCHEMA_VERSION
  ) {
    return {
      kind: 'unsupported_manifest',
      stateStoreExists: true,
      schemaVersion: versionProbe.value.schemaVersion,
      stateFingerprint: params.fingerprint,
    };
  }

  const decoded = Schema.decodeUnknownOption(DeploymentRecordSchema)(params.rawTarlane);
  if (decoded._tag === 'None') {
    return {
      kind: 'incomplete',
      stateStoreExists: true,
      presentResources: params.presentIds,
      missingResources: params.missingIds,
      detail: 'Deployment metadata record is incomplete or malformed.',
      stateFingerprint: params.fingerprint,
      unreadableRecord: true,
    };
  }

  const record = decoded.value;
  if (parseSemVerOption(record.releaseVersion) === undefined) {
    return {
      kind: 'unknown_release',
      stateStoreExists: true,
      releaseVersion: record.releaseVersion,
      stateFingerprint: params.fingerprint,
    };
  }

  if (params.missingIds.length > 0 || params.unstableRows.length > 0) {
    return {
      kind: 'incomplete',
      stateStoreExists: true,
      presentResources: params.presentIds,
      missingResources: params.missingIds,
      detail:
        params.unstableRows.length > 0
          ? `Interrupted deployment: resource(s) in transitional state (${params.unstableRows.map((r) => `${r.logicalId}:${r.status}`).join(', ')}).`
          : `Incomplete deployment: missing resource(s) ${params.missingIds.join(', ')}.`,
      stateFingerprint: params.fingerprint,
      partialRecord: record,
      migrationEvidence: params.migrationEvidence,
    };
  }

  return {
    kind: 'installed',
    stateStoreExists: true,
    record,
    stateFingerprint: params.fingerprint,
    migrationEvidence: params.migrationEvidence,
  };
}

/**
 * Classifies persisted Alchemy stack output and resource rows into a typed `StageInspectionResult`.
 */
export function classifyPersistedStageState(params: PersistedStageSnapshot): StageInspectionResult {
  const { output, resources } = params;
  const presentIds = resources.map((row) => row.logicalId);
  const presentSet = new Set(presentIds);
  const missingIds = REQUIRED_STAGE_RESOURCES.filter((id) => !presentSet.has(id));

  if (resources.length === 0 && output === undefined) {
    return {
      kind: 'not_installed',
      stateStoreExists: true,
      stateFingerprint: ABSENT_STAGE_FINGERPRINT,
    };
  }

  const fingerprint = computeStageStateFingerprint(params);
  const unstableRows = resources.filter((row) => !isStablePersistedRow(row));
  if (Predicate.isObject(output) && Predicate.hasProperty(output, 'tarlane')) {
    return classifyManagedOutput({
      rawTarlane: output.tarlane,
      presentIds,
      missingIds,
      unstableRows,
      fingerprint,
      migrationEvidence: readMigrationEvidence(resources),
    });
  }

  return {
    kind: 'incomplete',
    stateStoreExists: true,
    presentResources: presentIds,
    missingResources: missingIds,
    detail:
      unstableRows.length > 0
        ? `Incomplete or interrupted deployment: ${unstableRows.map((r) => `${r.logicalId} (${r.status})`).join(', ')}.`
        : 'Resources exist without a deployment record.',
    stateFingerprint: fingerprint,
  };
}
