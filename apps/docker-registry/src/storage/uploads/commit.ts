import type { DatabaseError } from '@tarlane/db/d1';

import { Database } from '@tarlane/db/d1';
import { parseDigest } from '@tarlane/oci';
import { Effect, Schema, Stream } from 'effect';

import type { DockerRegistryError } from '../../runtime/errors.ts';
import type { EndedUpload, UploadRow } from './errors.ts';

import { nowSeconds } from '../../runtime/time.ts';
import { BlobDigestInvalid, BlobDigestMismatch, BlobStore } from '../objects/blobs.ts';
import { ObjectIntentLost } from '../objects/intents.ts';
import { cancelQuietly, digestStream } from '../objects/streams.ts';
import { append, resolveChunkSize, uploadBodyStream } from './chunks.ts';
import {
  deleteUploadObjects,
  getUploadRow,
  logUploadCleanupFailure,
  MAX_UPLOAD_WRITER_SECONDS,
  MILLIS_PER_SECOND,
  UploadConflictError,
  UploadWriterExpiredError,
} from './errors.ts';
import { failUploadDigest } from './failed-digest.ts';

/**
 * Check a commit runs after the blob is stored and before the repository links it. A failure leaves
 * the blob unlinked and reaches the caller unchanged.
 */
type PublicationCheck = Effect.Effect<void, DockerRegistryError | DatabaseError>;

/**
 * Positional argument tuple for {@link commit}.
 */
export type CommitUploadArgs = [
  upload: UploadRow,
  expectedDigest: string,
  finalChunk: ReadableStream<Uint8Array> | Uint8Array,
  finalChunkSize?: number | null,
  maxReceivedSize?: number,
  declaredSize?: number | null,
  authorize?: PublicationCheck,
];

/**
 * Inputs for appending the final PUT body and freezing the upload's chunk set.
 */
type FreezeCommitInput = {
  /**
   * Active upload row before freezing.
   */
  readonly currentUpload: UploadRow;

  /**
   * Expected canonical blob digest.
   */
  readonly expectedDigest: string;

  /**
   * Final PUT body.
   */
  readonly finalChunk: ReadableStream<Uint8Array> | Uint8Array;

  /**
   * Declared byte length of `finalChunk`, or null when unknown.
   */
  readonly finalChunkSize: number | null;

  /**
   * Maximum total upload size allowed.
   */
  readonly maxReceivedSize: number;

  /**
   * Exact length implied by `Content-Range`, or null when unrestricted.
   */
  readonly declaredSize: number | null;
};

/**
 * Commits an upload as a content-addressed Docker blob.
 *
 * Fails with `BlobDigestInvalid` for a digest that is not canonical and with `BlobDigestMismatch`
 * when the uploaded bytes do not match it. A mismatch found while verifying the bytes also ends the
 * session and writes the failed push to the ledger before the error reaches the caller. Fails with
 * `ObjectIntentLost` only when the scheduled cleanup retired the object of two commit attempts in a
 * row, or both writers expire. The recorded chunks stay frozen with the expected digest and final
 * body length, so a retry only republishes them. A different digest or nonempty body length is
 * refused.
 */
export const commit = Effect.fn('UploadSessions.commit')(function* (...args: CommitUploadArgs) {
  const [
    upload,
    expectedDigest,
    finalChunk,
    rawFinalChunkSize,
    maxReceivedSize = Number.POSITIVE_INFINITY,
    declaredSize = null,
    authorize = Effect.void,
  ] = args;
  const finalChunkSize = resolveChunkSize(finalChunk, rawFinalChunkSize);
  if (parseDigest(expectedDigest) === null) {
    return yield* new BlobDigestInvalid({ digest: expectedDigest });
  }

  const currentUpload = yield* getUploadRow(upload.repository_name, upload.id, true);
  if (currentUpload === null) {
    return yield* new UploadConflictError();
  }

  if (currentUpload.expected_digest !== null) {
    const replayed = yield* validateFrozenRetry(currentUpload, expectedDigest, finalChunk);
    if (replayed !== null) {
      return replayed;
    }
  } else {
    yield* freezeUploadForCommit({
      currentUpload,
      expectedDigest,
      finalChunk,
      finalChunkSize,
      maxReceivedSize,
      declaredSize,
    });
  }

  const updatedUpload = yield* getUploadRow(upload.repository_name, upload.id, true);
  if (updatedUpload === null || updatedUpload.expected_digest !== expectedDigest) {
    return yield* new UploadConflictError();
  }

  const publish = Effect.gen(function* () {
    const result = yield* publishFrozenChunks(upload, updatedUpload, expectedDigest);
    yield* authorize;
    return yield* finalizeCommit(upload, updatedUpload, expectedDigest, result);
  });
  // The cleanup can collect a stored blob that has no link yet. The chunks are still in place, so
  // the blob is stored once more; a second loss is retryable for the client.
  return yield* publish.pipe(
    Effect.catchTag('BlobCollected', () => publish),
    Effect.catchTag('BlobCollected', () => Effect.fail(new ObjectIntentLost())),
  );
});

/**
 * Raised when the stored blob disappeared between publication and linking while the session is
 * still open.
 */
class BlobCollected extends Schema.TaggedError<BlobCollected>()('BlobCollected', {}) {}

/**
 * Validates a retry against a frozen upload, returning the committed result if already committed.
 */
const validateFrozenRetry = Effect.fnUntraced(function* (
  currentUpload: UploadRow,
  expectedDigest: string,
  finalChunk: ReadableStream<Uint8Array> | Uint8Array,
) {
  if (
    currentUpload.expected_digest !== expectedDigest ||
    currentUpload.commit_final_size === null
  ) {
    return yield* new UploadConflictError();
  }

  yield* validateCommitRetry(finalChunk, currentUpload.commit_final_size);
  if (currentUpload.status !== 'committed') {
    return null;
  }

  // A replay only reports the commit while the repository still links the
  // blob; after a blob delete the session is as unknown as any ended one.
  if (!(yield* repositoryLinksBlob(currentUpload.repository_name, expectedDigest))) {
    return yield* new UploadConflictError();
  }

  return { digest: expectedDigest, size: currentUpload.byte_offset };
});

/**
 * Appends any final PUT body and freezes `expected_digest` on the upload row.
 */
const freezeUploadForCommit = Effect.fnUntraced(function* (input: FreezeCommitInput) {
  const {
    currentUpload,
    expectedDigest,
    finalChunk,
    finalChunkSize,
    maxReceivedSize,
    declaredSize,
  } = input;
  const database = yield* Database;
  const size =
    finalChunkSize === 0
      ? currentUpload.byte_offset
      : yield* append(
          currentUpload,
          finalChunk,
          finalChunkSize,
          maxReceivedSize,
          declaredSize,
          expectedDigest,
        );
  // Empty final bodies still freeze the chunk set before publication. A
  // concurrent append or commit cannot change this session after the freeze.
  if (finalChunkSize === 0 || size === currentUpload.byte_offset) {
    const now = yield* nowSeconds;
    const frozen = yield* database.d1('dockerUploads.freezeCommit', (d1) =>
      d1
        .prepare(`
        UPDATE docker_uploads SET expected_digest = ?, commit_final_size = 0
        WHERE id = ? AND status IN ('started', 'receiving') AND byte_offset = ? AND expected_digest IS NULL AND expires_at > ?
      `)
        .bind(expectedDigest, currentUpload.id, size, now)
        .run(),
    );
    if (frozen.meta.changes !== 1) {
      return yield* new UploadConflictError();
    }
  }

  return undefined;
});

/**
 * Verifies the frozen upload chunks against `expectedDigest` before consulting global blob storage,
 * then streams them into `BlobStore` when not already stored (retrying once on
 * `ObjectIntentLost`).
 */
const publishFrozenChunks = Effect.fnUntraced(function* (
  upload: UploadRow,
  updatedUpload: UploadRow,
  expectedDigest: string,
) {
  const blobs = yield* BlobStore;
  const parsedDigest = parseDigest(expectedDigest);
  if (parsedDigest === null) {
    return yield* new BlobDigestInvalid({ digest: expectedDigest });
  }

  const size = updatedUpload.byte_offset;
  // Verify the uploaded bytes before checking docker_blobs or writing to R2 so
  // mismatched commits reject along one uniform path without revealing whether
  // another repository stores `expectedDigest`.
  const verifyChunks = Effect.scoped(
    Effect.gen(function* () {
      const body = yield* Effect.acquireRelease(uploadBodyStream(updatedUpload), (stream) =>
        cancelQuietly(stream),
      );
      const verified = yield* digestStream(body, parsedDigest.algorithm, updatedUpload.r2_key);
      if (verified.digest !== expectedDigest || verified.size !== size) {
        return yield* new BlobDigestMismatch({ expected: expectedDigest });
      }

      return undefined;
    }),
  );
  // The scope cancels the body stream on every exit, so an early failure never
  // leaves the chunk object that is open at that point unread.
  const commitChunks = Effect.scoped(
    Effect.gen(function* () {
      const body = yield* Effect.acquireRelease(uploadBodyStream(updatedUpload), (stream) =>
        cancelQuietly(stream),
      );
      return yield* blobs.commit(
        upload.repository_name,
        expectedDigest,
        body,
        size,
        upload.credential_id,
        { linkToRepository: false },
      );
    }),
  );
  const publish = Effect.gen(function* () {
    yield* verifyChunks;
    if (yield* blobs.hasStored(expectedDigest)) {
      return { digest: expectedDigest, size };
    }

    // The cleanup retired the commit's object while this request stalled. The
    // chunks are still in place, so the commit runs once more under a new key
    // instead of asking the client to resend the blob; a second loss reaches
    // the client as a retryable failure.
    return yield* commitChunks.pipe(Effect.catchTag('ObjectIntentLost', () => commitChunks));
  });
  return yield* publish.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const settled = yield* getUploadRow(upload.repository_name, upload.id, true);
        if (settled === null) {
          return yield* new UploadConflictError();
        }

        // A retry can commit first and delete a chunk this writer is still reading.
        if (settled.status === 'committed' && settled.expected_digest === expectedDigest) {
          return { digest: expectedDigest, size: settled.byte_offset };
        }

        if (Schema.is(BlobDigestInvalid)(error) || error._tag === 'BlobDigestMismatch') {
          yield* failUploadDigest(upload, expectedDigest);
        }

        return yield* error;
      }),
    ),
  );
});

/**
 * Marks the upload committed, links the blob, and best-effort deletes temporary chunk objects.
 */
const finalizeCommit = Effect.fnUntraced(function* (
  upload: UploadRow,
  updatedUpload: UploadRow,
  expectedDigest: string,
  result: { digest: string; size: number },
) {
  const ended = yield* finishUploadCommit(updatedUpload, expectedDigest);
  if (ended === null) {
    // A concurrent retry of the same PUT may have committed the session with
    // this digest first: the blob is published, so this one succeeds as well.
    const settled = yield* getUploadRow(upload.repository_name, upload.id, true);
    if (
      settled?.status === 'committed' &&
      settled.expected_digest === expectedDigest &&
      (yield* repositoryLinksBlob(upload.repository_name, expectedDigest))
    ) {
      return result;
    }

    // Still open and frozen for this digest: the session did not move, so only the blob is gone.
    // An expired session is not read back as open.
    if (
      settled !== null &&
      settled.status !== 'committed' &&
      settled.expected_digest === expectedDigest
    ) {
      return yield* new BlobCollected();
    }

    return yield* new UploadConflictError();
  }

  yield* deleteUploadObjects(ended).pipe(logUploadCleanupFailure);
  return result;
});

/**
 * Publishes the repository link and commits the frozen upload in one transaction.
 */
const finishUploadCommit = Effect.fnUntraced(function* (upload: UploadRow, digest: string) {
  const database = yield* Database;
  // A concurrent cancel or expiry makes both statements no-ops. The blob
  // row may also have been collected since verification of an older digest.
  const canCommit = `
    id = ?1 AND status IN ('started', 'receiving') AND byte_offset = ?2 AND expected_digest = ?3
      AND EXISTS (SELECT 1 FROM docker_blobs WHERE digest = ?3)
  `;
  const [, updated] = yield* database.d1('dockerUploads.commit', (d1) =>
    d1.batch<EndedUpload>([
      d1
        .prepare(`
        INSERT OR IGNORE INTO docker_repository_blobs (
          repository_name, blob_digest, linked_by_credential_id
        )
        SELECT repository_name, ?3, credential_id FROM docker_uploads WHERE ${canCommit}
          ON CONFLICT(repository_name, blob_digest) DO UPDATE SET created_at = unixepoch()
      `)
        .bind(upload.id, upload.byte_offset, digest),
      d1
        .prepare(`
        UPDATE docker_uploads
        SET status = 'committed', committed_blob_digest = ?3,
          cleanup_pending = 1, cleanup_generation = cleanup_generation + 1, updated_at = unixepoch()
        WHERE ${canCommit}
        RETURNING id, r2_key, r2_chunks_json, cleanup_generation
      `)
        .bind(upload.id, upload.byte_offset, digest),
    ]),
  );
  return updated?.results[0] ?? null;
});

/**
 * Reports whether a repository links a blob (one primary-key lookup).
 */
const repositoryLinksBlob = Effect.fnUntraced(function* (repository: string, digest: string) {
  const database = yield* Database;
  const row = yield* database.d1('dockerUploads.replayLink', (d1) =>
    d1
      .prepare(
        'SELECT 1 AS linked FROM docker_repository_blobs WHERE repository_name = ? AND blob_digest = ?',
      )
      .bind(repository, digest)
      .first<{ linked: number }>(),
  );
  return row !== null;
});

/**
 * Consumes a retry body with a bounded counter; zero bytes mean publication only.
 */
const validateCommitRetry = Effect.fnUntraced(function* (
  body: ReadableStream<Uint8Array> | Uint8Array,
  expectedSize: number,
) {
  let received = 0;
  /**
   * Counts received bytes and fails once they exceed the expected size.
   */
  const receive = (bytes: Uint8Array) => {
    received += bytes.byteLength;
    return received > expectedSize ? Effect.fail(new UploadConflictError()) : Effect.void;
  };
  if (body instanceof Uint8Array) {
    yield* receive(body);
  } else {
    yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => new UploadConflictError(),
    }).pipe(
      Stream.runForEach(receive),
      Effect.timeoutOrElse({
        duration: MAX_UPLOAD_WRITER_SECONDS * MILLIS_PER_SECOND,
        orElse: () => Effect.fail(new UploadWriterExpiredError()),
      }),
    );
  }

  if (received !== 0 && received !== expectedSize) {
    return yield* new UploadConflictError();
  }

  return undefined;
});
