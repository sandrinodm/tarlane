import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Ref, Schema } from 'effect';

import { dockerNamespaceSql } from '../objects/keys.ts';
import { MAX_UPLOAD_WRITER_SECONDS } from '../uploads/errors.ts';
import { noActiveUploadReferenceSql, noObjectReferenceSql } from '../uploads/objects.ts';
import { OBJECT_DELETION_GRACE_SECONDS, R2_PAGE_KEYS } from './uploads.ts';

/**
 * Due row fetched from `docker_object_deletions` for {@link drainObjectDeletions}.
 */
type DueDeletionRow = {
  /**
   * Queued object or marker key.
   */
  object_key: string;

  /**
   * Upload id for a write marker, or null for an object key.
   */
  upload_id: string | null;
};

/**
 * Prefix-sweep row queued when retiring a write marker.
 */
type PendingSweepRow = {
  /**
   * Queue key of the sweep row.
   */
  readonly key: string;

  /**
   * Session prefix to sweep.
   */
  readonly prefix: string;

  /**
   * Upload id whose write marker triggered the sweep.
   */
  readonly upload: string | null;
};

/**
 * Encodes a string array as JSON for D1 `json_each` parameters.
 */
const encodeStringList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Encodes pending sweep descriptors as JSON for D1 `json_each` parameters.
 */
const encodePendingSweeps = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        /**
         * Queue key of the sweep row.
         */
        key: Schema.String,

        /**
         * Session prefix to sweep.
         */
        prefix: Schema.String,

        /**
         * Upload id whose write marker triggered the sweep.
         */
        upload: Schema.NullOr(Schema.String),
      }),
    ),
  ),
);

/**
 * Works through the entries queued in `docker_object_deletions` that have waited longer than
 * {@link OBJECT_DELETION_GRACE_SECONDS}, within the run's object budget:
 *
 * - An object key that a manifest or blob row references is dropped from the queue without being
 *   deleted (a trigger queues it again when the row lets go of it);
 * - An upload write marker whose session is still active is left alone, whatever its age; once its
 *   session has ended (or its row is gone) and it has waited the maximum writer lifetime plus the
 *   deletion grace, it flags the session for one more sweep and is replaced by the session's single
 *   prefix-sweep row (see {@link sweepWritePrefixes});
 * - Any other object key is claimed (which blocks its publication) and deleted from R2. A key a
 *   trigger queued (`writer_done`) then leaves the queue: a row referenced it, so its put had
 *   returned and nothing can still write it. A writer's own key stays as a claimed tombstone due
 *   once more at its first claim plus the writer lifetime plus one grace, so a put whose body R2
 *   had already read when its writer gave up is deleted too; that second delete removes the row, so
 *   every key is deleted at most twice. Keys whose deletion fails are moved to the back of the
 *   queue and the run goes on with the others;
 * - A key outside the registry's namespaces (`docker/manifests/`, `docker/blobs/`, `docker/uploads/`)
 *   is never claimed and is dropped from the queue without being deleted: the bucket is shared with
 *   npm, and no registry writer queues such a key.
 *
 * Every statement finds its rows through an index: the queue by `created_at` (an index that holds
 * no prefix-sweep rows), references by the unique `r2_key` columns and sessions by their primary
 * key, so the cost does not grow with the number of upload sessions ever stored or sweeps
 * outstanding.
 */
export const drainObjectDeletions = Effect.fnUntraced(function* (
  now: number,
  budget: Ref.Ref<number>,
) {
  const cutoff = now - OBJECT_DELETION_GRACE_SECONDS;
  const writerCutoff = now - MAX_UPLOAD_WRITER_SECONDS - OBJECT_DELETION_GRACE_SECONDS;
  yield* dropReferencedObjectDeletions(cutoff);

  let deleted = 0;
  while ((yield* Ref.get(budget)) > 0) {
    const limit = Math.min(R2_PAGE_KEYS, yield* Ref.get(budget));
    const entries = yield* selectDueObjectDeletions(cutoff, writerCutoff, limit);
    if (entries.length === 0) {
      break;
    }

    yield* Ref.update(budget, (value) => value - entries.length);
    const candidates = entries
      .filter((entry) => entry.upload_id === null)
      .map((entry) => entry.object_key);
    const keys = yield* claimQueuedObjects(now, cutoff, candidates);
    const markers = entries.filter((entry) => entry.upload_id !== null);
    if (keys.length === 0 && markers.length === 0) {
      // The claim refused the whole page (a row changed since the select).
      // Stop instead of selecting the same page again: the rest waits for
      // the next run, and the budget stays with the steps after this one.
      break;
    }

    const removed = yield* deleteClaimedObjects(keys);
    yield* finalizeObjectDeletionPage({ now, writerCutoff, markers, keys, removed });
    if (removed) {
      deleted += keys.length;
    }
  }

  return deleted;
});

/**
 * Drops queued keys that are now live again or outside the Docker namespaces.
 */
const dropReferencedObjectDeletions = Effect.fnUntraced(function* (cutoff: number) {
  const database = yield* Database;
  yield* database.d1('dockerCleanup.objectDeletionsReferenced', (d1) =>
    d1
      .prepare(
        `
          DELETE FROM docker_object_deletions
          WHERE created_at <= ? AND sweep_prefix IS NULL
            AND (
              EXISTS (SELECT 1 FROM docker_manifests m WHERE m.r2_key = docker_object_deletions.object_key)
              OR EXISTS (SELECT 1 FROM docker_blobs b WHERE b.r2_key = docker_object_deletions.object_key)
              OR NOT ${dockerNamespaceSql('object_key')}
            )
        `,
      )
      .bind(cutoff)
      .run(),
  );
});

/**
 * Selects one page of due object keys and write markers that have no live references.
 */
const selectDueObjectDeletions = Effect.fnUntraced(function* (
  cutoff: number,
  writerCutoff: number,
  limit: number,
) {
  const database = yield* Database;
  const rows = yield* database.d1('dockerCleanup.objectDeletions', (d1) =>
    d1
      .prepare(
        `
          SELECT d.object_key, d.upload_id FROM docker_object_deletions d
          WHERE d.created_at <= ? AND d.sweep_prefix IS NULL
            AND (d.upload_id IS NULL OR d.created_at <= ?)
            AND NOT EXISTS (SELECT 1 FROM docker_manifests m WHERE m.r2_key = d.object_key)
            AND NOT EXISTS (SELECT 1 FROM docker_blobs b WHERE b.r2_key = d.object_key)
            AND ${noActiveUploadReferenceSql('d.object_key')}
            AND (d.upload_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM docker_uploads u WHERE u.id = d.upload_id AND u.status IN ('started', 'receiving')
            ))
          ORDER BY d.created_at, d.object_key
          LIMIT ?
        `,
      )
      .bind(cutoff, writerCutoff, limit)
      .all<DueDeletionRow>(),
  );
  return rows.results;
});

/**
 * Atomically claims due object keys so concurrent publications observe `claimed_at` and roll back.
 */
const claimQueuedObjects = Effect.fnUntraced(function* (
  now: number,
  cutoff: number,
  candidates: ReadonlyArray<string>,
) {
  if (candidates.length === 0) {
    return [];
  }

  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.claimObjects', (d1) =>
    d1
      .prepare(`
        UPDATE docker_object_deletions SET claimed_at = COALESCE(claimed_at, ?)
        WHERE object_key IN (SELECT value FROM json_each(?)) AND created_at <= ?
          AND upload_id IS NULL AND sweep_prefix IS NULL AND ${dockerNamespaceSql('object_key')}
          AND ${noObjectReferenceSql('docker_object_deletions.object_key')}
        RETURNING object_key
      `)
      .bind(now, encodeStringList(candidates), cutoff)
      .all<{ object_key: string }>(),
  );
  return result.results.map((entry) => entry.object_key);
});

/**
 * Deletes claimed keys from R2, returning false on a transient R2 failure so they are retried.
 */
const deleteClaimedObjects = Effect.fnUntraced(function* (keys: ReadonlyArray<string>) {
  if (keys.length === 0) {
    return true;
  }

  const storage = yield* ObjectStorage;
  return yield* storage.delete([...keys]).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning(
        'docker queued object deletion failed; retrying in a later run',
        error,
      ).pipe(
        Effect.annotateLogs({
          event: 'docker.cleanup.object_deletion_failed',
          keys: keys.length,
        }),
        Effect.as(false),
      ),
    ),
  );
});

/**
 * Inputs for settling one page of claimed object keys and retired write markers.
 */
type FinalizeDeletionPageInput = {
  /**
   * Current cleanup timestamp in Unix seconds.
   */
  readonly now: number;

  /**
   * Cutoff timestamp for expired write markers and second-pass tombstones.
   */
  readonly writerCutoff: number;

  /**
   * Due write marker rows selected on this page.
   */
  readonly markers: ReadonlyArray<DueDeletionRow>;

  /**
   * Claimed object keys processed on this page.
   */
  readonly keys: ReadonlyArray<string>;

  /**
   * Whether the R2 delete call succeeded for `keys`.
   */
  readonly removed: boolean;
};

/**
 * Retires processed write markers and advances or removes claimed deletion rows in one batch.
 */
const finalizeObjectDeletionPage = Effect.fnUntraced(function* (input: FinalizeDeletionPageInput) {
  const database = yield* Database;
  yield* database.d1('dockerCleanup.objectDeletionsDone', (d1) =>
    d1.batch([
      ...buildMarkerRetireStatements(d1, input.now, input.writerCutoff, input.markers),
      ...buildKeyResolutionStatements(d1, input),
    ]),
  );
});

/**
 * Builds the D1 statements that turn expired write markers into durable prefix-sweep rows.
 */
function buildMarkerRetireStatements(
  d1: D1Database,
  now: number,
  writerCutoff: number,
  markers: ReadonlyArray<DueDeletionRow>,
): Array<D1PreparedStatement> {
  if (markers.length === 0) {
    return [];
  }

  const uploads = [
    ...new Set(markers.flatMap((entry) => (entry.upload_id === null ? [] : [entry.upload_id]))),
  ];
  const sweeps = new Map<string, PendingSweepRow>();
  for (const entry of markers) {
    const prefix = sessionKeyOfMarker(entry.object_key);
    if (prefix !== null) {
      sweeps.set(prefix, { key: sweepKeyOf(prefix), prefix, upload: entry.upload_id });
    }
  }

  return [
    // The session has ended and every writer deadline plus the margin
    // has passed: sweep its prefix once more after retiring the marker.
    d1
      .prepare(
        `
          UPDATE docker_uploads
          SET cleanup_pending = 1, cleanup_generation = cleanup_generation + 1
          WHERE id IN (SELECT value FROM json_each(?)) AND status NOT IN ('started', 'receiving')
        `,
      )
      .bind(encodeStringList(uploads)),
    // Keep generations monotonic even when another run already retired
    // the previous row: a recreated prefix cannot reuse an old token.
    d1.prepare(`
      INSERT INTO docker_object_reconciliation (id, sweep_generation) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET sweep_generation = sweep_generation + 1
    `),
    // One durable sweep row per session prefix, independent of the
    // session row (the queue has no foreign key), so a repository
    // delete cascading away the session cannot drop the obligation.
    // A row already waiting for its final sweep starts over: this
    // marker's writer needs the same coverage.
    d1
      .prepare(
        `
          INSERT INTO docker_object_deletions (object_key, sweep_prefix, sweep_upload_id, created_at, sweep_generation)
          SELECT json_extract(value, '$.key'), json_extract(value, '$.prefix'), json_extract(value, '$.upload'), ?,
            (SELECT sweep_generation FROM docker_object_reconciliation WHERE id = 1)
          FROM json_each(?) WHERE true
          ON CONFLICT (object_key) DO UPDATE SET claimed_at = NULL, created_at = excluded.created_at,
            sweep_generation = excluded.sweep_generation
        `,
      )
      .bind(now, encodePendingSweeps([...sweeps.values()])),
    d1
      .prepare(
        `
          DELETE FROM docker_object_deletions
          WHERE object_key IN (SELECT value FROM json_each(?)) AND upload_id IS NOT NULL AND created_at <= ?
        `,
      )
      .bind(encodeStringList(markers.map((entry) => entry.object_key)), writerCutoff),
  ];
}

/**
 * Builds the D1 statements that retire deleted keys, schedule second-pass tombstones, or requeue
 * failed deletes.
 */
function buildKeyResolutionStatements(
  d1: D1Database,
  input: FinalizeDeletionPageInput,
): Array<D1PreparedStatement> {
  if (input.keys.length === 0) {
    return [];
  }

  const keysJson = encodeStringList(input.keys);
  if (!input.removed) {
    return [
      d1
        .prepare(
          'UPDATE docker_object_deletions SET created_at = ? WHERE object_key IN (SELECT value FROM json_each(?))',
        )
        .bind(input.now, keysJson),
    ];
  }

  return [
    // A trigger-queued key needs no second delete. A tombstone whose
    // first claim is a writer lifetime plus a grace old was deleted
    // for the second time in this run. Both leave the queue.
    d1
      .prepare(
        `
          DELETE FROM docker_object_deletions
          WHERE object_key IN (SELECT value FROM json_each(?)) AND (writer_done = 1 OR claimed_at <= ?)
        `,
      )
      .bind(keysJson, input.writerCutoff),
    // A fresh tombstone is due exactly once more: one grace after its
    // first claim plus the writer lifetime, never in this run.
    d1
      .prepare(
        `
          UPDATE docker_object_deletions SET created_at = claimed_at + ?
          WHERE object_key IN (SELECT value FROM json_each(?))
        `,
      )
      .bind(MAX_UPLOAD_WRITER_SECONDS, keysJson),
  ];
}

/**
 * Queue key of the prefix-sweep row of one session key: one row per session.
 */
function sweepKeyOf(sessionKey: string): string {
  return `${sessionKey}.sweep`;
}

/**
 * The session key a write marker belongs to (`<session key>.writes/<id>`), or null when the marker
 * key is not under the upload prefix.
 */
function sessionKeyOfMarker(marker: string): string | null {
  const end = marker.lastIndexOf('.writes/');
  if (end <= 0) {
    return null;
  }

  const key = marker.slice(0, end);
  return key.startsWith('docker/uploads/') ? key : null;
}
