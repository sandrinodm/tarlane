import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Ref, Schema } from 'effect';

import {
  noObjectReferenceSql,
  objectKeyPages,
  unreferencedUploadObjects,
  uploadNamespaceSql,
  UPLOAD_OBJECT_PREFIX,
} from '../uploads/objects.ts';

/**
 * Maximum rows each cleanup step handles per scheduled run, keeping one run well inside Worker
 * subrequest and CPU limits.
 */
export const CLEANUP_BATCH_SIZE = 200;

/**
 * How long a queued object key waits before the cleanup may delete it. A manifest push queues its
 * key before it writes the object, and a pull that resolved a row a re-push replaced still reads
 * the old object, so this must protect readers during replacement. The cron runs hourly. Upload
 * write markers wait the maximum writer lifetime plus this margin and, whatever their age, are
 * never taken while their session is active.
 */
export const OBJECT_DELETION_GRACE_SECONDS = 60 * 60;

/**
 * Keys per R2 delete or list call.
 */
export const R2_PAGE_KEYS = 1000;

/**
 * Most R2 multipart uploads of ended sessions one run aborts: one R2 call each.
 */
const MULTIPART_ABORTS_PER_RUN = 40;

/**
 * How many multipart aborts run at once.
 */
const MULTIPART_ABORT_CONCURRENCY = 6;

/**
 * Matches the R2 error for a multipart upload that does not exist (code 10024, `NoSuchUpload`).
 */
const MISSING_MULTIPART_UPLOAD_PATTERN = /\(10024\)|NoSuchUpload/;

/**
 * Encodes pairs of `[id, multipartUploadId]` as JSON for D1 `json_each` parameters.
 */
const encodeStringPairs = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

/**
 * Encodes pairs of `[id, generation]` as JSON for D1 `json_each` parameters.
 */
const encodeStringNumberPairs = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Number]))),
);

/**
 * Encodes a string list as JSON for D1 `json_each` parameters.
 */
const encodeStringList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Cancels expired, unfinished uploads and flags them as owing the deletion of their temporary
 * objects, which {@link cleanPendingUploads} then performs. Chunk-holding uploads are prioritized
 * ahead of empty sessions so a burst of empty upload starts cannot starve R2 reclamation. The
 * session is cancelled and flagged in one statement, so a failure while deleting objects never
 * loses track of them.
 */
export const cleanupExpiredUploads = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.expiredUploads', (d1) =>
    d1
      .prepare(
        `
          UPDATE docker_uploads
          SET status = 'cancelled', cleanup_pending = 1, cleanup_generation = cleanup_generation + 1, updated_at = unixepoch()
          WHERE id IN (
            SELECT id
            FROM docker_uploads
            WHERE expires_at < ? AND status IN ('started', 'receiving')
            ORDER BY (r2_chunks_json <> '[]' OR r2_multipart_upload_id IS NOT NULL OR byte_offset > 0) DESC, expires_at ASC
            LIMIT ?
          )
        `,
      )
      .bind(now, CLEANUP_BATCH_SIZE)
      .run(),
  );
  return result.meta.changes;
});

/**
 * Catches up on sessions that code from before durable cleanup ended after the migration ran: they
 * reach a terminal status at cleanup generation zero (the migration moved every session that was
 * terminal then off zero, and every end statement since bumps it). Each is moved off zero once, and
 * flagged `cleanup_pending` when it recorded chunks or holds a multipart upload, so
 * {@link cleanPendingUploads} sweeps its chunk prefix and deletes its key. Only the deploy window
 * between migration and Worker deploy produces such rows; the statement reads them through a
 * partial index that is otherwise empty.
 */
export const flagUnregisteredEndedUploads = Effect.fnUntraced(function* () {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.unregisteredUploads', (d1) =>
    d1
      .prepare(
        `
          UPDATE docker_uploads
          SET cleanup_generation = cleanup_generation + 1,
            cleanup_pending = CASE
              WHEN r2_multipart_upload_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM docker_upload_chunk_objects c WHERE c.upload_id = docker_uploads.id)
              THEN 1 ELSE cleanup_pending END
          WHERE id IN (
            SELECT id FROM docker_uploads
            WHERE cleanup_generation = 0 AND status IN ('committed', 'cancelled', 'failed')
            LIMIT ?
          )
          RETURNING cleanup_pending
        `,
      )
      .bind(CLEANUP_BATCH_SIZE)
      .all<{ cleanup_pending: number }>(),
  );
  return result.results.filter((row) => row.cleanup_pending === 1).length;
});

/**
 * Aborts the R2 multipart upload still recorded on ended sessions. Only the first registry versions
 * used multipart; an upload they never completed (cancelled or expired sessions) keeps its parts in
 * R2 without any object listing showing them. The session's id is cleared once R2 confirmed the
 * abort or reported the upload gone (aborting a completed or aborted upload changes nothing). The
 * same batch queues its completed object before clearing the metadata, independently of
 * deploy-window catch-up. A session is aborted at most once more after that. A failed abort is
 * logged and moves the session to the back of the queue. At most {@link MULTIPART_ABORTS_PER_RUN}
 * sessions per run, one grace after they ended, read through a partial index of sessions that hold
 * an id.
 */
export const abortEndedMultipartUploads = Effect.fnUntraced(function* (now: number) {
  const database = yield* Database;
  const storage = yield* ObjectStorage;
  const rows = yield* database.d1('dockerCleanup.multipartUploads', (d1) =>
    d1
      .prepare(
        `
          SELECT id, r2_key, r2_multipart_upload_id FROM docker_uploads
          WHERE r2_multipart_upload_id IS NOT NULL AND updated_at <= ?
            AND status IN ('committed', 'cancelled', 'failed')
          ORDER BY updated_at
          LIMIT ?
        `,
      )
      .bind(now - OBJECT_DELETION_GRACE_SECONDS, MULTIPART_ABORTS_PER_RUN)
      .all<{ id: string; r2_key: string; r2_multipart_upload_id: string }>(),
  );
  const uploads = rows.results;
  if (uploads.length === 0) {
    return 0;
  }

  const outcomes = yield* Effect.forEach(
    uploads,
    (upload) => {
      if (!upload.r2_key.startsWith(UPLOAD_OBJECT_PREFIX)) {
        return Effect.succeed(true);
      }

      return storage
        .use('multipart.abort', upload.r2_key, (r2) =>
          r2.resumeMultipartUpload(upload.r2_key, upload.r2_multipart_upload_id).abort(),
        )
        .pipe(
          Effect.as(true),
          Effect.catch((error) =>
            isMissingMultipartUpload(error.cause)
              ? Effect.succeed(true)
              : Effect.logWarning(
                  'docker multipart upload abort failed; retrying in a later run',
                  error,
                ).pipe(
                  Effect.annotateLogs({
                    event: 'docker.cleanup.multipart_abort_failed',
                    uploadId: upload.id,
                  }),
                  Effect.as(false),
                ),
          ),
        );
    },
    { concurrency: MULTIPART_ABORT_CONCURRENCY },
  );
  const aborted = uploads.filter((_, index) => outcomes[index] === true);
  const failed = uploads.filter((_, index) => outcomes[index] !== true);
  const abortedJson = encodeStringPairs(
    aborted.map((upload): [string, string] => [upload.id, upload.r2_multipart_upload_id]),
  );
  const failedJson = encodeStringList(failed.map((upload) => upload.id));
  yield* database.d1('dockerCleanup.multipartUploadsDone', (d1) =>
    d1.batch([
      // An abort frees unfinished parts, but leaves a completed object behind.
      // Preserve that obligation even if catch-up failed or selected other rows.
      d1
        .prepare(
          `
            INSERT OR IGNORE INTO docker_object_deletions (object_key, writer_done, created_at)
            SELECT u.r2_key, 1, ? FROM docker_uploads u
            WHERE u.id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
              AND (u.id, u.r2_multipart_upload_id) IN (
                SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
              )
              AND u.status IN ('committed', 'cancelled', 'failed')
              AND ${uploadNamespaceSql('u.r2_key')}
              AND ${noObjectReferenceSql('u.r2_key')}
          `,
        )
        .bind(now, abortedJson, abortedJson),
      // Clears only the upload id the abort was for.
      d1
        .prepare(
          `
            UPDATE docker_uploads SET r2_multipart_upload_id = NULL, r2_parts_json = '[]'
            WHERE status IN ('committed', 'cancelled', 'failed')
              AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
              AND (id, r2_multipart_upload_id) IN (
                SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
              )
          `,
        )
        .bind(abortedJson, abortedJson),
      d1
        .prepare(
          'UPDATE docker_uploads SET updated_at = ? WHERE id IN (SELECT value FROM json_each(?))',
        )
        .bind(now, failedJson),
    ]),
  );
  return aborted.length;
});

/**
 * Whether an R2 failure says the multipart upload does not exist (R2 error 10024, `NoSuchUpload`):
 * nothing is left to abort.
 */
function isMissingMultipartUpload(cause: unknown): boolean {
  return MISSING_MULTIPART_UPLOAD_PATTERN.test(String(cause));
}

/**
 * Deletes the temporary objects of sessions flagged `cleanup_pending`, within the run's object
 * budget, and clears the flag only once a listing of the session's chunk prefix came back empty and
 * its own key was deleted. Listing also covers chunks a failed request wrote but never recorded.
 *
 * A session whose deletion fails is logged and moved to the back of the queue (its `updated_at` is
 * bumped), and the run goes on with the next one, so one session that keeps failing never holds up
 * the others.
 */
export const cleanPendingUploads = Effect.fnUntraced(function* (
  now: number,
  budget: Ref.Ref<number>,
) {
  const database = yield* Database;
  const result = yield* database.d1('dockerCleanup.pendingUploads', (d1) =>
    d1
      .prepare(
        `
          SELECT id, r2_key, cleanup_generation
          FROM docker_uploads
          WHERE cleanup_pending = 1 AND status IN ('committed', 'cancelled', 'failed')
          ORDER BY updated_at
          LIMIT ?
        `,
      )
      .bind(CLEANUP_BATCH_SIZE)
      .all<{ id: string; r2_key: string; cleanup_generation: number }>(),
  );
  const uploads = yield* sweepSessionObjects(
    result.results,
    (upload) => upload.r2_key,
    budget,
    (upload, error) =>
      Effect.logWarning('docker upload cleanup failed; retrying in a later run', error).pipe(
        Effect.annotateLogs({ event: 'docker.cleanup.upload_failed', uploadId: upload.id }),
      ),
  );
  const cleaned = uploads.done;
  const deferred = [...uploads.failed, ...uploads.incomplete].map((upload) => upload.id);
  if (cleaned.length > 0 || deferred.length > 0) {
    // One statement each, whatever the number of sessions: a JSON array is one
    // bound value. The clear finds its rows through the primary key and only
    // clears the generation the run observed (newer cleanup work stays flagged).
    const observed = encodeStringNumberPairs(
      cleaned.map((upload): [string, number] => [upload.id, upload.cleanup_generation]),
    );
    const deferredJson = encodeStringList(deferred);
    yield* database.d1('dockerCleanup.pendingUploadsDone', (d1) =>
      d1.batch([
        // Prefix sweeps miss legacy chunks stored elsewhere in the upload namespace.
        // Register exact keys before releasing the terminal row's references.
        d1
          .prepare(`
          INSERT OR IGNORE INTO docker_object_deletions (object_key, writer_done, created_at)
          SELECT c.object_key, 1, ?1
          FROM json_each(?2) observed
          JOIN docker_uploads u ON u.id = json_extract(observed.value, '$[0]')
            AND u.cleanup_generation = json_extract(observed.value, '$[1]')
          JOIN docker_upload_chunk_objects c ON c.upload_id = u.id
          WHERE u.status IN ('committed', 'cancelled', 'failed')
            AND ${uploadNamespaceSql('c.object_key')} AND c.object_key <> u.r2_key
            AND (c.object_key < u.r2_key || '.chunks/' OR c.object_key >= u.r2_key || '.chunks0')
            AND ${noObjectReferenceSql('c.object_key')}
        `)
          .bind(now - OBJECT_DELETION_GRACE_SECONDS, observed),
        d1
          .prepare(
            `
              UPDATE docker_uploads SET cleanup_pending = 0, r2_chunks_json = '[]'
              WHERE status IN ('committed', 'cancelled', 'failed')
                AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
                AND (id, cleanup_generation) IN (
                  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
                )
            `,
          )
          .bind(observed, observed),
        d1
          .prepare(
            'UPDATE docker_uploads SET updated_at = ? WHERE id IN (SELECT value FROM json_each(?))',
          )
          .bind(now, deferredJson),
      ]),
    );
  }

  return cleaned.length;
});

/**
 * Lists pending prefixes, checks references in one D1 batch, then deletes the unreferenced keys. A
 * failed list or delete leaves that session queued.
 */
export const sweepSessionObjects = Effect.fnUntraced(function* <T>(
  sessions: ReadonlyArray<T>,
  keyOf: (session: T) => string,
  budget: Ref.Ref<number>,
  logFailure: (session: T, error: unknown) => Effect.Effect<void>,
) {
  const storage = yield* ObjectStorage;
  const listed: Array<{ session: T; pages: Array<Array<string>>; complete: boolean }> = [];
  const failed: Array<T> = [];
  for (const session of sessions) {
    if ((yield* Ref.get(budget)) <= 1) {
      break;
    }

    const listing = yield* listSessionObjects(keyOf(session), budget).pipe(
      Effect.catch((error) => logFailure(session, error).pipe(Effect.as(null))),
    );
    if (listing === null) {
      failed.push(session);
    } else {
      listed.push({ session, ...listing });
    }
  }

  const removable = yield* unreferencedUploadObjects(listed.flatMap(({ pages }) => pages.flat()));
  // Keep the normal path to one R2 request per page across all sessions.
  // If R2 refuses a batch, isolate the failing session so others can finish.
  const allDeleted = yield* Effect.forEach(
    objectKeyPages([...removable]),
    (keys) => storage.delete(keys),
    { concurrency: 1, discard: true },
  ).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const done: Array<T> = [];
  const incomplete: Array<T> = [];
  const sweptChunks: Array<T> = [];
  for (const { session, pages, complete } of listed) {
    const deleted =
      allDeleted ||
      (yield* Effect.forEach(
        pages,
        (page) => {
          const keys = page.filter((key) => removable.has(key));
          return keys.length === 0 ? Effect.void : storage.delete(keys);
        },
        { concurrency: 1, discard: true },
      ).pipe(
        Effect.as(true),
        Effect.catch((error) => logFailure(session, error).pipe(Effect.as(false))),
      ));
    if (!deleted) {
      failed.push(session);
    } else if (complete) {
      done.push(session);
      if (pages.some((page) => page.some((key) => key !== keyOf(session) && removable.has(key)))) {
        sweptChunks.push(session);
      }
    } else {
      incomplete.push(session);
    }
  }

  return { done, failed, incomplete, sweptChunks };
});

/**
 * Lists one session's temporary keys, walking past protected legacy objects. A partial listing
 * spends this run's budget and leaves the session pending.
 */
const listSessionObjects = Effect.fnUntraced(function* (key: string, budget: Ref.Ref<number>) {
  const storage = yield* ObjectStorage;
  const pages: Array<Array<string>> = [];
  if (!key.startsWith(UPLOAD_OBJECT_PREFIX)) {
    return { pages, complete: true };
  }

  let cursor: string | undefined;
  for (;;) {
    const remaining = yield* Ref.get(budget);
    if (remaining <= 1) {
      return { pages, complete: false };
    }

    const listOptions: R2ListOptions = {
      prefix: `${key}.chunks/`,
      limit: Math.min(R2_PAGE_KEYS - 1, remaining - 1),
    };
    if (cursor !== undefined) {
      listOptions.cursor = cursor;
    }

    const page = yield* storage.list(listOptions);
    const keys = page.objects.map((object) => object.key);
    if (!page.truncated) {
      keys.push(key);
    }

    pages.push(keys);
    yield* Ref.update(budget, (value) => value - keys.length);
    if (!page.truncated) {
      return { pages, complete: true };
    }

    cursor = page.cursor;
  }
});
