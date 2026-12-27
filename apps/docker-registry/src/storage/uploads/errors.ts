import type { Cause } from 'effect';

import { Database } from '@tarlane/db/d1';
import { ObjectStorage } from '@tarlane/storage';
import { Effect, Schema } from 'effect';

import { nowSeconds } from '../../runtime/time.ts';
import { parseJsonArrayEntries } from '../json.ts';
import { MAX_OBJECT_WRITER_SECONDS } from '../objects/intents.ts';
import { objectKeyPages, unreferencedUploadObjects, UPLOAD_OBJECT_PREFIX } from './objects.ts';

/**
 * Milliseconds in one second, to convert the Clock's millisecond time to seconds.
 */
export const MILLIS_PER_SECOND = 1000;

/**
 * Maximum time one upload request may spend writing its body, in seconds, counted from the start of
 * the append. Six hours let a body of the default 5 GiB `MAX_BLOB_BYTES` finish at a sustained 2
 * Mbit/s (21,475 s). The scheduled cleanup keeps a write marker this long plus its deletion grace.
 */
export const MAX_UPLOAD_WRITER_SECONDS = MAX_OBJECT_WRITER_SECONDS;

/**
 * Most chunk objects one upload session may hold. Each PATCH adds at least one R2 object and is
 * replayed at commit, so an unbounded count lets one credential grow a session (and its commit)
 * without limit.
 */
export const MAX_UPLOAD_CHUNKS = 4000;

/**
 * Largest serialized `r2_chunks_json` an upload session may hold. Every chunk entry carries its
 * full object key (which includes the repository name), so the count alone does not bound the
 * column; D1 rejects rows near 2,000,000 bytes, so the cap stays well below that.
 */
export const MAX_UPLOAD_CHUNKS_JSON_BYTES = 1_500_000;

/**
 * Most concurrent active upload sessions one credential may hold open.
 */
export const MAX_ACTIVE_UPLOADS_PER_CREDENTIAL = 64;

/**
 * Longest client-controlled text stored in `docker_push_attempts`.
 */
const PUSH_ATTEMPT_TEXT_LIMIT = 256;

/**
 * Upload Row shape.
 */
export type UploadRow = {
  /**
   * Id value.
   */
  id: string;

  /**
   * Repository name value.
   */
  repository_name: string;

  /**
   * Credential id value.
   */
  credential_id: string | null;

  /**
   * Status value.
   */
  status: string;

  /**
   * R2 key value.
   */
  r2_key: string;

  /**
   * R2 multipart upload id value.
   */
  r2_multipart_upload_id: string | null;

  /**
   * R2 parts json value.
   */
  r2_parts_json: string;

  /**
   * R2 chunks json value.
   */
  r2_chunks_json: string;

  /**
   * Byte offset value.
   */
  byte_offset: number;

  /**
   * Digest that freezes the recorded chunks for publication retries.
   */
  expected_digest: string | null;

  /**
   * Length of the final PUT body, retained even after temporary chunks are deleted.
   */
  commit_final_size: number | null;
};

/**
 * Upload Chunk shape.
 */
export type UploadChunk = {
  /**
   * Key value.
   */
  key: string;

  /**
   * Offset value.
   */
  offset: number;

  /**
   * Size value.
   */
  size: number;
};

/**
 * Columns of a session returned by the statement that ended it.
 */
export type EndedUpload = Pick<UploadRow, 'id' | 'r2_key' | 'r2_chunks_json'> & {
  /**
   * Monotonic cleanup generation recorded when the session ended.
   */
  cleanup_generation: number;
};

/**
 * Upload Too Large Error class.
 */
export class UploadTooLargeError extends Schema.TaggedError<UploadTooLargeError>()(
  'UploadTooLargeError',
  {},
) {}

/**
 * Raised when an append lost a race: the session's offset moved, or it was cancelled, committed or
 * expired, since the request read it. Nothing the request wrote is left behind.
 */
export class UploadConflictError extends Schema.TaggedError<UploadConflictError>()(
  'UploadConflictError',
  {},
) {}

/**
 * Raised when a body is not as long as the `Content-Range` it came with declared. Nothing is
 * recorded and the upload offset is unchanged.
 */
export class UploadBodyLengthError extends Schema.TaggedError<UploadBodyLengthError>()(
  'UploadBodyLengthError',
  {},
) {}

/**
 * Raised when an upload session would exceed {@link MAX_UPLOAD_CHUNKS} chunk objects.
 */
export class UploadTooManyChunksError extends Schema.TaggedError<UploadTooManyChunksError>()(
  'UploadTooManyChunksError',
  {},
) {}

/**
 * Raised when a credential already holds {@link MAX_ACTIVE_UPLOADS_PER_CREDENTIAL} active upload
 * sessions.
 */
export class UploadTooManySessionsError extends Schema.TaggedError<UploadTooManySessionsError>()(
  'UploadTooManySessionsError',
  {},
) {}

/**
 * A request exhausted its bounded lifetime for writing temporary upload pieces.
 */
export class UploadWriterExpiredError extends Schema.TaggedError<UploadWriterExpiredError>()(
  'UploadWriterExpiredError',
  {},
) {}

/**
 * Reports whether adding one more chunk entry keeps the session within {@link MAX_UPLOAD_CHUNKS}
 * and {@link MAX_UPLOAD_CHUNKS_JSON_BYTES}.
 *
 * The new entry is measured with worst-case `offset` and `size` digits so the check can run before
 * the chunk object is written.
 */
export function chunkListHasRoom(existing: ReadonlyArray<UploadChunk>, key: string): boolean {
  if (existing.length >= MAX_UPLOAD_CHUNKS) {
    return false;
  }

  const candidate = { key, offset: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER };
  const bytes = new TextEncoder().encode(JSON.stringify([...existing, candidate])).byteLength;
  return bytes <= MAX_UPLOAD_CHUNKS_JSON_BYTES;
}

/**
 * Truncates client-controlled text before it is stored in the push ledger.
 */
export function truncatePushAttemptText(value: string): string {
  return value.length > PUSH_ATTEMPT_TEXT_LIMIT ? value.slice(0, PUSH_ATTEMPT_TEXT_LIMIT) : value;
}

/**
 * Legacy entries still refer to an object even if their byte metadata is invalid.
 */
const isRecordedObject = Schema.is(
  Schema.Struct({
    /**
     * Temporary R2 object key recorded for a chunk.
     */
    key: Schema.String,
  }),
);

/**
 * Shape of one stored chunk entry.
 */
const isUploadChunk = Schema.is(
  Schema.Struct({
    /**
     * Temporary R2 object key for the chunk.
     */
    key: Schema.String,

    /**
     * Starting byte offset of the chunk within the upload.
     */
    offset: Schema.Number,

    /**
     * Byte length of the chunk.
     */
    size: Schema.Number,
  }),
);

/**
 * Reads an upload's stored chunk list, dropping malformed entries.
 */
export function parseUploadChunks(value: string): Array<UploadChunk> {
  return parseJsonArrayEntries(value, isUploadChunk);
}

/**
 * Logs a failed deletion of an upload's temporary objects instead of failing the request: the
 * session keeps `cleanup_pending`, so the scheduled cleanup deletes the objects later.
 */
export const logUploadCleanupFailure = Effect.catchCause((cause: Cause.Cause<unknown>) =>
  Effect.logWarning('docker upload chunk cleanup failed', cause).pipe(
    Effect.annotateLogs({ event: 'docker.upload.chunk_cleanup_failed' }),
  ),
);

/**
 * Deletes objects a request wrote but never recorded. When R2 refuses, a session that has already
 * ended is flagged `cleanup_pending` again, so the scheduled cleanup lists its prefix and finds
 * them even if the session's own cleanup already finished. A session that is still active is left
 * alone: the statement that ends it sets the flag. Never fails.
 */
export const discardWrittenObjects = Effect.fnUntraced(function* (
  uploadId: string,
  keys: ReadonlyArray<string>,
) {
  const storage = yield* ObjectStorage;
  const database = yield* Database;
  if (keys.length === 0) {
    return;
  }

  const temporary = keys.filter((key) => key.startsWith(UPLOAD_OBJECT_PREFIX));
  if (temporary.length === 0) {
    return;
  }

  yield* storage.delete(temporary).pipe(
    Effect.catch(() =>
      database.d1('dockerUploads.flagStrayObjects', (d1) =>
        d1
          .prepare(
            `
              UPDATE docker_uploads SET cleanup_pending = 1, cleanup_generation = cleanup_generation + 1
              WHERE id = ? AND status NOT IN ('started', 'receiving')
            `,
          )
          .bind(uploadId)
          .run(),
      ),
    ),
    logUploadCleanupFailure,
  );
});

/**
 * Loads an upload row by repository and UUID, hiding expired, cancelled, failed, and (by default)
 * committed sessions.
 */
export const getUploadRow = Effect.fnUntraced(function* (
  repository: string,
  uploadId: string,
  includeCommitted = false,
) {
  const database = yield* Database;
  const now = yield* nowSeconds;
  const row = yield* database.d1('dockerUploads.find', (d1) =>
    d1
      .prepare(
        `
      SELECT
        id,
        repository_name,
        credential_id,
        status,
        r2_key,
        r2_multipart_upload_id,
        r2_parts_json,
        r2_chunks_json,
        byte_offset,
        expected_digest,
        commit_final_size,
        expires_at
      FROM docker_uploads
      WHERE id = ? AND repository_name = ?
    `,
      )
      .bind(uploadId, repository)
      .first<UploadRow & { expires_at: number }>(),
  );
  if (row === null) {
    return null;
  }

  const isCommittedHidden = row.status === 'committed' && !includeCommitted;
  const isEnded = row.status === 'cancelled' || row.status === 'failed';
  const isExpired = row.status !== 'committed' && row.expires_at <= now;
  if (isCommittedHidden || isEnded || isExpired) {
    return null;
  }

  const { expires_at: _expiresAt, ...upload } = row;
  return upload;
});

/**
 * Deletes every temporary object an ended session recorded (its chunk objects and its own key), in
 * R2-sized batches two calls at a time, then clears its `cleanup_pending` flag, but only when a
 * listing of the chunk prefix comes back empty. Otherwise (a request that lost a race may still be
 * writing or removing its own chunks) the flag stays set and the scheduled cleanup, which lists the
 * prefix, finishes the job.
 */
export const deleteUploadObjects = Effect.fnUntraced(function* (upload: EndedUpload) {
  const storage = yield* ObjectStorage;
  const database = yield* Database;
  const keys = [
    ...parseJsonArrayEntries(upload.r2_chunks_json, isRecordedObject).map((entry) => entry.key),
    upload.r2_key,
  ];
  const removable = yield* unreferencedUploadObjects(keys);
  yield* Effect.forEach(objectKeyPages([...removable]), (batch) => storage.delete(batch), {
    concurrency: 2,
    discard: true,
  });
  if (upload.r2_key.startsWith(UPLOAD_OBJECT_PREFIX)) {
    const left = yield* storage.list({ prefix: `${upload.r2_key}.chunks/`, limit: 1 });
    if (left.objects.length > 0 || left.truncated) {
      return;
    }
  }

  yield* database.d1('dockerUploads.cleanupDone', (d1) =>
    d1
      .prepare(
        `UPDATE docker_uploads SET cleanup_pending = 0, r2_chunks_json = '[]'
         WHERE id = ? AND cleanup_generation = ? AND status IN ('committed', 'cancelled', 'failed')`,
      )
      .bind(upload.id, upload.cleanup_generation)
      .run(),
  );
});
