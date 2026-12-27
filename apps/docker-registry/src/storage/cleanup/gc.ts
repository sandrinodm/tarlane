import { Database } from '@tarlane/db/d1';
import { Effect, Schema } from 'effect';

import { CLEANUP_BATCH_SIZE } from './uploads.ts';

/**
 * Grace period before unreferenced blobs and soft-deleted manifests are swept.
 *
 * Pushes upload blobs before the manifest that references them, so a blob is only considered
 * garbage once it has been unreferenced for this long.
 */
const GARBAGE_GRACE_SECONDS = 24 * 60 * 60;

/**
 * How long expired bearer sessions are kept for audit lookups.
 */
const BEARER_SESSION_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/**
 * How long failed push attempts are kept in the push ledger.
 */
const FAILED_PUSH_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * Encodes `[repositoryName, digest]` pairs as JSON for D1 `json_each` parameters.
 */
const encodeManifestPairs = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

/**
 * Encodes a digest list as JSON for D1 `json_each` parameters.
 */
const encodeDigestList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Removes bearer sessions that expired more than the retention window ago.
 */
export const cleanupBearerSessions = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.bearerSessions', (d1) =>
    d1
      .prepare(
        `
          DELETE FROM docker_bearer_sessions
          WHERE id IN (
            SELECT id
            FROM docker_bearer_sessions
            WHERE expires_at < ?
            LIMIT ?
          )
        `,
      )
      .bind(now - BEARER_SESSION_RETENTION_SECONDS, CLEANUP_BATCH_SIZE)
      .run(),
  );
  return result.meta.changes;
});

/**
 * Removes failed push attempts older than the retention window.
 */
export const cleanupFailedPushAttempts = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.failedPushAttempts', (d1) =>
    d1
      .prepare(
        `
          DELETE FROM docker_push_attempts
          WHERE id IN (
            SELECT id
            FROM docker_push_attempts
            WHERE status = 'failed' AND started_at < ?
            LIMIT ?
          )
        `,
      )
      .bind(now - FAILED_PUSH_RETENTION_SECONDS, CLEANUP_BATCH_SIZE)
      .run(),
  );
  return result.meta.changes;
});

/**
 * Purges manifests that were soft-deleted longer ago than the grace period.
 */
export const purgeDeletedManifests = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const cutoff = now - GARBAGE_GRACE_SECONDS;
  const result = yield* database.d1('dockerCleanup.deletedManifests', (d1) =>
    d1
      .prepare(
        `
          SELECT repository_name, digest
          FROM docker_manifests
          WHERE deleted_at IS NOT NULL AND deleted_at <= ?
          LIMIT ?
        `,
      )
      .bind(cutoff, CLEANUP_BATCH_SIZE)
      .all<{ repository_name: string; digest: string }>(),
  );
  const candidates = result.results;
  if (candidates.length === 0) {
    return 0;
  }

  // A manifest re-pushed after the select has deleted_at cleared, so the
  // conditional delete skips it. Descriptors go only once their manifest row
  // is gone. A trigger queues the object key of every deleted row in the same
  // statement, so a purged row can never lose track of its R2 object. Each
  // statement takes every candidate as one JSON value, so the batch is two
  // statements however many candidates there are.
  const candidatesJson = encodeManifestPairs(
    candidates.map((manifest): [string, string] => [manifest.repository_name, manifest.digest]),
  );
  const batch = yield* database.d1('dockerCleanup.purgeManifests', (d1) =>
    d1.batch<{ digest: string }>([
      d1
        .prepare(
          `
            DELETE FROM docker_manifests
            WHERE deleted_at IS NOT NULL AND deleted_at <= ?
              AND (repository_name, digest) IN (
                SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
              )
            RETURNING digest
          `,
        )
        .bind(cutoff, candidatesJson),
      d1
        .prepare(
          `
            DELETE FROM docker_manifest_descriptors
            WHERE (repository_name, manifest_digest) IN (
                SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
              )
              AND NOT EXISTS (
                SELECT 1 FROM docker_manifests m
                WHERE m.repository_name = docker_manifest_descriptors.repository_name
                  AND m.digest = docker_manifest_descriptors.manifest_digest
              )
          `,
        )
        .bind(candidatesJson),
    ]),
  );
  return (batch[0]?.results ?? []).length;
});

/**
 * Removes repository blob links that no retained manifest in that repository references and that
 * are older than the grace period.
 */
export const unlinkUnreferencedBlobs = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.unlinkBlobs', (d1) =>
    d1
      .prepare(
        `
          DELETE FROM docker_repository_blobs
          WHERE rowid IN (
            SELECT rb.rowid
            FROM docker_repository_blobs rb
            WHERE rb.created_at < ?
              AND NOT EXISTS (
                SELECT 1
                FROM docker_manifest_descriptors d
                INNER JOIN docker_manifests m
                  ON m.repository_name = d.repository_name AND m.digest = d.manifest_digest
                WHERE d.repository_name = rb.repository_name
                  AND d.target_kind = 'blob'
                  AND d.target_digest = rb.blob_digest
              )
            LIMIT ?
          )
        `,
      )
      .bind(now - GARBAGE_GRACE_SECONDS, CLEANUP_BATCH_SIZE)
      .run(),
  );
  return result.meta.changes;
});

/**
 * Deletes old blobs without links. With deletion off only reclaim cancelled uploads, including
 * sessions that expired during publication.
 */
export const deleteUnlinkedBlobs = Effect.fnUntraced(function* (
  now: number,
  enableDelete: boolean,
) {
  const database = yield* Database;
  const scope = enableDelete
    ? ''
    : `AND b.digest IN (
    SELECT expected_digest FROM docker_uploads
    WHERE status = 'cancelled' AND expected_digest IS NOT NULL
  )`;
  const result = yield* database.d1('dockerCleanup.unlinkedBlobs', (d1) =>
    d1
      .prepare(
        `
          SELECT b.digest
          FROM docker_blobs b
          WHERE b.created_at < ?
            ${scope}
            AND NOT EXISTS (SELECT 1 FROM docker_repository_blobs rb WHERE rb.blob_digest = b.digest)
          LIMIT ?
        `,
      )
      .bind(now - GARBAGE_GRACE_SECONDS, CLEANUP_BATCH_SIZE)
      .all<{ digest: string }>(),
  );
  const blobs = result.results;
  if (blobs.length === 0) {
    return 0;
  }

  // Re-check links inside the delete so a blob relinked by a concurrent push
  // or mount since the select is kept. RETURNING reports exactly the rows this
  // run removed. A trigger queues the object key of every deleted row in the
  // same statement, so a removed row never loses track of its R2 object. The
  // candidates are one JSON value, so this is one statement.
  const deleted = yield* database.d1('dockerCleanup.deleteBlobs', (d1) =>
    d1
      .prepare(
        `
          DELETE FROM docker_blobs
          WHERE created_at < ? AND digest IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM docker_repository_blobs rb WHERE rb.blob_digest = docker_blobs.digest)
          RETURNING digest
        `,
      )
      .bind(now - GARBAGE_GRACE_SECONDS, encodeDigestList(blobs.map((blob) => blob.digest)))
      .all<{ digest: string }>(),
  );
  return deleted.results.length;
});
