import type { BatchItem } from '@tarlane/db/sql';

import {
  attachments,
  generatePrefixedId,
  oidcReplayNonces,
  packageChanges,
  packageVersions,
  stagedVersions,
  tokens,
} from '@tarlane/db';
import { Database } from '@tarlane/db/d1';
import * as Sql from '@tarlane/db/sql';
import { sql } from '@tarlane/db/sql';
import { nextRevisionInPlace } from '@tarlane/npm/registry';
import { ObjectStorage } from '@tarlane/storage';
import { maintenanceStep } from '@tarlane/workers';
import { Effect } from 'effect';

import { unixSeconds } from '../../runtime/time.ts';
import { SigningKeys } from '../signing.ts';
import { deleteUnusedPlaceholder, STAGED_VERSION_TTL_SECONDS } from '../staging/index.ts';
import {
  cleanupAbandonedPublishes,
  cleanupQuarantine,
  sweepPublishCopies,
  sweepHookDeliveries,
  sweepOrphanedCacheFills,
  sweepOrphanedStagedObjects,
} from './sweeps.ts';

export {
  CACHE_FILL_ORPHAN_SECONDS,
  CACHE_FILL_SWEEP_CURSOR_KEY,
  cleanupQuarantine,
  HOOK_PAYLOAD_SWEEP_CURSOR_KEY,
  QUARANTINE_RETENTION_SECONDS,
  QUARANTINE_SWEEP_CURSOR_KEY,
  STAGED_SWEEP_CURSOR_KEY,
  sweepHookDeliveries,
  sweepOrphanedCacheFills,
  sweepOrphanedStagedObjects,
} from './sweeps.ts';

/**
 * Maximum abandoned attempts or staged versions handled per scheduled run.
 */
const CLEANUP_BATCH_SIZE = 100;

/**
 * Rows read per run when looking for unsigned versions: five batches' worth.
 */
const UNSIGNED_VERSIONS_SCAN_LIMIT = CLEANUP_BATCH_SIZE * 5;

/**
 * Rows read per run when looking for expired install sessions: ten batches' worth.
 */
const INSTALL_SESSIONS_SCAN_LIMIT = CLEANUP_BATCH_SIZE * 10;

/**
 * R2 list page size for the quarantine sweep, R2's maximum.
 */
const QUARANTINE_LIST_LIMIT = 1000;

/**
 * R2 list pages inspected per run when sweeping orphaned cache fills, which bounds the work of one
 * run on a large cache.
 */
const CACHE_FILL_MAX_PAGES = 5;

/**
 * Expired install session tokens are deleted this long after they expire. Every CI install mints
 * one; the audit log keeps the exchange history.
 */
export const OIDC_INSTALL_SESSION_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * Counts reported by one npm cleanup run.
 */
type NpmCleanupResult = {
  /**
   * Expired OIDC replay nonces removed.
   */
  replayNonces: number;

  /**
   * Abandoned publish attempts whose R2 objects were deleted.
   */
  abandonedPublishes: number;

  /**
   * Temporary copies removed after interrupted activation cleanup.
   */
  orphanedPublishCopies: number;

  /**
   * Quarantined objects deleted after the retention window.
   */
  quarantinedObjects: number;

  /**
   * Staged versions that expired without review.
   */
  expiredStagedVersions: number;

  /**
   * Orphaned temporary upstream cache fill objects deleted.
   */
  orphanedCacheFills: number;

  /**
   * Staged-upload objects without a staged version row deleted.
   */
  orphanedStagedObjects: number;

  /**
   * Versions given a registry signature with the current signing key.
   */
  signedVersions: number;

  /**
   * Change feed rows older than the retention window that were removed.
   */
  prunedChanges: number;

  /**
   * Expired OIDC install session tokens deleted after the retention window.
   */
  prunedInstallSessions: number;

  /**
   * Hook delivery rows past their maximum age and stored hook payloads left without a delivery,
   * deleted.
   */
  expiredHookDeliveries: number;
};

/**
 * How long `/_changes` keeps history; followers older than this resync.
 */
const CHANGE_RETENTION_SECONDS = 90 * 24 * 60 * 60;

/**
 * Runs scheduled npm registry maintenance.
 *
 * `at` pins the Unix time in seconds the sweep works against; it defaults to the current time.
 */
export const runNpmCleanup = Effect.fn('runNpmCleanup')(function* (at?: number) {
  const now = at ?? (yield* unixSeconds);
  // Steps are independent: one failing (say, R2 being unavailable) must not
  // stop nonce expiry or signing.
  const failedSteps: Array<string> = [];
  const replayNonces = yield* maintenanceStep(
    'replayNonces',
    cleanupReplayNonces(now),
    0,
    failedSteps,
  );
  const abandonedPublishes = yield* maintenanceStep(
    'abandonedPublishes',
    cleanupAbandonedPublishes(now),
    0,
    failedSteps,
  );
  const orphanedPublishCopies = yield* maintenanceStep(
    'publishCopies',
    sweepPublishCopies(now),
    0,
    failedSteps,
  );
  const quarantinedObjects = yield* maintenanceStep(
    'quarantine',
    cleanupQuarantine(now),
    0,
    failedSteps,
  );
  const expiredStagedVersions = yield* maintenanceStep(
    'stagedVersions',
    expireStagedVersions(now),
    0,
    failedSteps,
  );
  const orphanedCacheFills = yield* maintenanceStep(
    'cacheFills',
    cleanupOrphanedCacheFills(now),
    0,
    failedSteps,
  );
  const orphanedStagedObjects = yield* maintenanceStep(
    'stagedObjects',
    cleanupOrphanedStagedObjects(now),
    0,
    failedSteps,
  );
  const signedVersions = yield* maintenanceStep(
    'signatures',
    signUnsignedVersions(),
    0,
    failedSteps,
  );
  const prunedChanges = yield* maintenanceStep('changes', pruneChanges(now), 0, failedSteps);
  const prunedInstallSessions = yield* maintenanceStep(
    'installSessions',
    pruneInstallSessions(now),
    0,
    failedSteps,
  );
  const expiredHookDeliveries = yield* maintenanceStep(
    'hookDeliveries',
    cleanupHookDeliveries(now),
    0,
    failedSteps,
  );
  const result: NpmCleanupResult = {
    replayNonces,
    abandonedPublishes,
    orphanedPublishCopies,
    quarantinedObjects,
    expiredStagedVersions,
    orphanedCacheFills,
    orphanedStagedObjects,
    signedVersions,
    prunedChanges,
    prunedInstallSessions,
    expiredHookDeliveries,
  };
  // Warn when a step failed so alerting on log level catches partial runs.
  yield* (failedSteps.length === 0 ? Effect.logInfo : Effect.logWarning)(
    'npm cleanup finished',
  ).pipe(Effect.annotateLogs({ event: 'npm.cleanup.finished', ...result, failedSteps }));
  return result;
});

/**
 * Signs active versions that have no registry signature, or one made with a previous key, so `npm
 * audit signatures` covers versions published before signing was configured and keeps working after
 * a key rotation.
 */
const signUnsignedVersions = Effect.fnUntraced(function* () {
  const signing = yield* SigningKeys;
  const key = yield* signing.current;
  if (key === null) {
    return 0;
  }

  yield* signing.retain(key);
  const database = yield* Database;
  const rows = yield* database.query('cleanup.unsignedVersions', (db) =>
    Sql.rows(
      {
        packageName: packageVersions.fields.packageName,
        version: packageVersions.fields.version,
        integrity: attachments.fields.sha512Integrity,
      },
      db`SELECT "npm_package_versions"."package_name" AS "packageName", "npm_package_versions"."version", "npm_attachments"."sha512_integrity" AS "integrity"
FROM "npm_package_versions"
INNER JOIN "npm_attachments" ON (("npm_attachments"."package_name" = "npm_package_versions"."package_name") AND ("npm_attachments"."version" = "npm_package_versions"."version") AND ("npm_attachments"."kind" = ${'tarball'}))
WHERE (("npm_package_versions"."status" = ${'active'}) AND ("npm_attachments"."sha512_integrity" IS NOT NULL) AND ((("npm_package_versions"."registry_signature" IS NULL) OR ("npm_package_versions"."registry_signature_key_id" <> ${key.keyId})))) LIMIT ${UNSIGNED_VERSIONS_SCAN_LIMIT}`,
    ),
  );

  const statements: Array<BatchItem> = [];
  const updatedAt = yield* unixSeconds;
  for (const row of rows) {
    const signature = yield* signing.sign(key, row.packageName, row.version, row.integrity ?? '');
    statements.push(
      database.client`UPDATE "npm_package_versions" SET "registry_signature" = ${signature.sig}, "registry_signature_key_id" = ${signature.keyid}
WHERE (("npm_package_versions"."package_name" = ${row.packageName}) AND ("npm_package_versions"."version" = ${row.version}))`,
    );
  }

  const signedVersions = statements.length;
  for (const packageName of new Set(rows.map((row) => row.packageName))) {
    statements.push(
      database.client`UPDATE "npm_packages" SET "updated_at" = ${updatedAt}, "metadata_rev" = ${nextRevisionInPlace}
WHERE "npm_packages"."name" = ${packageName}`,
    );
  }

  const [firstStatement, ...restStatements] = statements;
  if (firstStatement !== undefined) {
    yield* database.query('cleanup.signVersions', (db) =>
      Sql.batch(db, [firstStatement, ...restStatements]),
    );
  }

  return signedVersions;
});

/**
 * Deletes change feed rows past the retention window.
 */
const pruneChanges = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const deleted = yield* database.query('cleanup.changes', (db) =>
    Sql.rows(
      { seq: packageChanges.fields.seq },
      db`DELETE FROM "npm_package_changes"
WHERE "npm_package_changes"."created_at" < ${now - CHANGE_RETENTION_SECONDS}
RETURNING "seq"`,
    ),
  );
  return deleted.length;
});

/**
 * Deletes OIDC install session tokens that expired before the retention window; their scope,
 * session, and workload link rows cascade. Publish sessions are kept because published versions and
 * staged versions point at their tokens.
 */
const pruneInstallSessions = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const cutoff = now - OIDC_INSTALL_SESSION_RETENTION_SECONDS;
  const deleted = yield* database.query('cleanup.installSessions', (db) =>
    Sql.rows(
      { id: tokens.fields.id },
      db`DELETE FROM "npm_tokens"
WHERE (("npm_tokens"."kind" = ${'oidc_session'}) AND ("npm_tokens"."expires_at" < ${cutoff}) AND ("npm_tokens"."id" IN ${sql`(SELECT "npm_oidc_sessions"."token_id" AS "tokenId"
FROM "npm_oidc_sessions"
WHERE (("npm_oidc_sessions"."kind" = ${'install'}) AND ("npm_oidc_sessions"."expires_at" < ${cutoff})) LIMIT ${INSTALL_SESSIONS_SCAN_LIMIT})`}))
RETURNING "id"`,
    ),
  );
  return deleted.length;
});

/**
 * Deletes OIDC replay nonces whose tokens are too old to be accepted.
 */
const cleanupReplayNonces = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const deleted = yield* database.query('cleanup.replayNonces', (db) =>
    Sql.rows(
      { jtiHash: oidcReplayNonces.fields.jtiHash },
      db`DELETE FROM "npm_oidc_replay_nonces"
WHERE "npm_oidc_replay_nonces"."expires_at" < ${now}
RETURNING "jti_hash" AS "jtiHash"`,
    ),
  );
  return deleted.length;
});

/**
 * One scheduled run of the orphaned staged object sweep.
 */
const cleanupOrphanedStagedObjects = (now: number) =>
  sweepOrphanedStagedObjects(now, {
    maxPages: CACHE_FILL_MAX_PAGES,
    pageSize: QUARANTINE_LIST_LIMIT,
  });

/**
 * One scheduled run of the orphaned cache fill sweep.
 */
const cleanupOrphanedCacheFills = (now: number) =>
  sweepOrphanedCacheFills(now, { maxPages: CACHE_FILL_MAX_PAGES, pageSize: QUARANTINE_LIST_LIMIT });

/**
 * Removes staged versions nobody approved or deleted within the TTL, deleting their staged objects
 * and recording a system audit event.
 */
const expireStagedVersions = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const expired = yield* database.query('cleanup.expiredStagedVersions', (db) =>
    Sql.rows(
      {
        id: stagedVersions.fields.id,
        packageName: stagedVersions.fields.packageName,
        version: stagedVersions.fields.version,
        documentR2Key: stagedVersions.fields.documentR2Key,
        tarballR2Key: stagedVersions.fields.tarballR2Key,
      },
      db`SELECT "npm_staged_versions"."id",
  "npm_staged_versions"."package_name" AS "packageName",
  "npm_staged_versions"."version",
  "npm_staged_versions"."document_r2_key" AS "documentR2Key",
  "npm_staged_versions"."tarball_r2_key" AS "tarballR2Key"
FROM "npm_staged_versions"
WHERE "npm_staged_versions"."created_at" < ${now - STAGED_VERSION_TTL_SECONDS} LIMIT ${CLEANUP_BATCH_SIZE}`,
    ),
  );
  const placeholderCleanups = [...new Set(expired.map((row) => row.packageName))].map(
    (packageName) => deleteUnusedPlaceholder(database.client, packageName),
  );
  const [first, ...rest] = [
    ...expired.flatMap((row) => [
      database.client`DELETE FROM "npm_staged_versions"
WHERE "npm_staged_versions"."id" = ${row.id}`,
      database.client`INSERT INTO "audit_logs" ${database.client.insert({
        id: generatePrefixedId('evt'),
        eventType: 'npm.package.stage.expire',
        actorType: 'system',
        targetType: 'artifact',
        targetId: row.packageName,
        artifactKind: 'npm_package',
        artifactName: row.packageName,
        artifactReference: row.version,
        payloadJson: JSON.stringify({ stageId: row.id, ttlSeconds: STAGED_VERSION_TTL_SECONDS }),
        createdAt: now,
      })}`,
    ]),
    ...placeholderCleanups,
  ];
  if (first === undefined) {
    return 0;
  }

  yield* database.query('cleanup.expireStagedVersions', (db) => Sql.batch(db, [first, ...rest]));
  yield* storage.deleteQuietly(expired.flatMap((row) => [row.documentR2Key, row.tarballR2Key]));
  return expired.length;
});

/**
 * One scheduled run of the hook delivery sweep.
 */
const cleanupHookDeliveries = (now: number) =>
  sweepHookDeliveries(now, {
    rowLimit: CLEANUP_BATCH_SIZE,
    maxPages: CACHE_FILL_MAX_PAGES,
    pageSize: QUARANTINE_LIST_LIMIT,
  });
