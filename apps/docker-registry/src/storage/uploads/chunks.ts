import type { DatabaseError } from '@tarlane/db/d1';

import { Ids } from '@tarlane/crypto';
import { Database } from '@tarlane/db/d1';
import { ObjectStorage, StorageError } from '@tarlane/storage';
import { Clock, Effect, Stream } from 'effect';

import type { UploadChunk, UploadRow } from './errors.ts';

import { nowSeconds } from '../../runtime/time.ts';
import { fixedLengthBody } from '../objects/streams.ts';
import { createCoalescingBuffer } from './buffer.ts';
import {
  chunkListHasRoom,
  discardWrittenObjects,
  MAX_UPLOAD_WRITER_SECONDS,
  MILLIS_PER_SECOND,
  parseUploadChunks,
  UploadBodyLengthError,
  UploadConflictError,
  UploadTooLargeError,
  UploadTooManyChunksError,
  UploadWriterExpiredError,
} from './errors.ts';

/**
 * Largest temporary chunk object written for a request body of unknown length.
 *
 * Docker streams each layer as one PATCH without `Content-Length`; splitting that body into bounded
 * objects keeps Worker memory flat for large layers.
 */
const STREAMED_PIECE_BYTES = 16 * 1024 * 1024;

/**
 * Positional argument tuple for {@link append}.
 */
export type AppendUploadArgs = [
  upload: UploadRow,
  chunk: ReadableStream<Uint8Array> | Uint8Array,
  size?: number | null,
  maxReceivedSize?: number,
  declaredSize?: number | null,
  commitDigest?: string | null,
];

/**
 * The write marker of one request: queued once, before the request's first R2 put, whatever the
 * number of pieces it writes.
 */
type WriteMarker = {
  /**
   * Queue key of the marker. It sits under the session key but is not an R2 object; the cleanup
   * never deletes it from R2.
   */
  readonly key: string;

  /**
   * Queues the marker unless it is queued already.
   */
  readonly ensureQueued: Effect.Effect<void, DatabaseError, Database>;

  /**
   * Fails before any put whose request deadline has passed.
   */
  readonly checkDeadline: Effect.Effect<void, UploadWriterExpiredError>;
};

/**
 * Inputs for writing a chunk whose byte length is known up front.
 */
type WriteKnownLengthInput = {
  /**
   * Active upload row.
   */
  readonly upload: UploadRow;

  /**
   * Chunks already recorded on the upload.
   */
  readonly existingChunks: ReadonlyArray<UploadChunk>;

  /**
   * Request body bytes or stream.
   */
  readonly chunk: ReadableStream<Uint8Array> | Uint8Array;

  /**
   * Known byte length of `chunk`.
   */
  readonly size: number;

  /**
   * Write marker guarding this request's puts.
   */
  readonly marker: WriteMarker;
};

/**
 * Inputs for streaming an unknown-length request body into bounded chunk objects.
 */
type WriteStreamedInput = {
  /**
   * Active upload row.
   */
  readonly upload: UploadRow;

  /**
   * Chunks already recorded on the upload.
   */
  readonly existingChunks: ReadonlyArray<UploadChunk>;

  /**
   * Request body stream.
   */
  readonly stream: ReadableStream<Uint8Array>;

  /**
   * Maximum total upload byte size allowed.
   */
  readonly maxReceivedSize: number;

  /**
   * Exact chunk size implied by `Content-Range`, or null when unrestricted.
   */
  readonly declaredSize: number | null;

  /**
   * Write marker guarding this request's puts.
   */
  readonly marker: WriteMarker;
};

/**
 * Inputs for recording newly written chunks and clearing the request write marker in D1.
 */
type RecordAppendedChunksInput = {
  /**
   * Active upload row read before the write.
   */
  readonly upload: UploadRow;

  /**
   * Existing chunks before this append.
   */
  readonly existingChunks: ReadonlyArray<UploadChunk>;

  /**
   * Newly written chunk metadata.
   */
  readonly written: ReadonlyArray<UploadChunk>;

  /**
   * Last written chunk (guaranteed present).
   */
  readonly lastWritten: UploadChunk;

  /**
   * Write marker key queued for this request.
   */
  readonly markerKey: string;

  /**
   * Digest freezing the upload when appending a final PUT body, or null for PATCH.
   */
  readonly commitDigest: string | null;
};

/**
 * Resolves the declared byte length of a chunk when the caller omitted an explicit size.
 */
export function resolveChunkSize(
  chunk: ReadableStream<Uint8Array> | Uint8Array,
  rawSize: number | null | undefined,
): number | null {
  if (rawSize !== undefined) {
    return rawSize;
  }

  return chunk instanceof Uint8Array ? chunk.byteLength : null;
}

/**
 * Appends a request chunk to temporary chunk-object storage.
 *
 * `size` is the byte length the request declared with `Content-Length` (null for a body without
 * one). `declaredSize` is a length the client only implied, through `Content-Range`: the body is
 * streamed and must turn out to be exactly that long, otherwise nothing is recorded.
 *
 * Every write uses chunk keys of its own and is published with one conditional update (`status`
 * active and `byte_offset` unchanged since the caller read the row). Before its first R2 put the
 * request queues one write marker (see {@link queueWriteMarker}); the batch that records the chunks
 * takes it off the queue again. A request that lost a race deletes its unrecorded objects. An
 * ambiguous outcome (an error or interruption while the update may still have committed) deletes
 * nothing: the objects stay under the session prefix and the marker stays queued, so the sweep that
 * follows the end of the session removes whatever was not recorded.
 */
export const append = Effect.fn('UploadSessions.append')(function* (...args: AppendUploadArgs) {
  const [
    upload,
    chunk,
    rawSize,
    maxReceivedSize = Number.POSITIVE_INFINITY,
    declaredSize = null,
    commitDigest = null,
  ] = args;
  const size = resolveChunkSize(chunk, rawSize);
  if (size === 0) {
    return upload.byte_offset;
  }

  if (size !== null && upload.byte_offset + size > maxReceivedSize) {
    return yield* new UploadTooLargeError();
  }

  // Read before the marker is queued, so the deadline never ends later than
  // the marker's creation time plus the writer lifetime.
  const deadline = (yield* Clock.currentTimeMillis) + MAX_UPLOAD_WRITER_SECONDS * MILLIS_PER_SECOND;
  const existingChunks = parseUploadChunks(upload.r2_chunks_json);
  const marker = yield* writeMarker(upload, deadline);
  const write =
    chunk instanceof Uint8Array || size !== null
      ? writeKnownLengthChunk({ upload, existingChunks, chunk, size: size ?? 0, marker }).pipe(
          Effect.map((item) => [item]),
        )
      : writeStreamedChunks({
          upload,
          existingChunks,
          stream: chunk,
          maxReceivedSize,
          declaredSize,
          marker,
        });
  // Both writers tear their body down on interruption without waiting on the
  // client, so the timeout ends the request at the deadline.
  const written = yield* write.pipe(
    Effect.timeoutOrElse({
      duration: Math.max(0, deadline - (yield* Clock.currentTimeMillis)),
      orElse: () => Effect.fail(new UploadWriterExpiredError()),
    }),
  );
  const lastWritten = written.at(-1);
  if (lastWritten === undefined) {
    return upload.byte_offset;
  }

  return yield* recordAppendedChunks({
    upload,
    existingChunks,
    written,
    lastWritten,
    markerKey: marker.key,
    commitDigest,
  });
});

/**
 * Publishes written chunk metadata with a conditional D1 update and cleans up on a lost race.
 */
const recordAppendedChunks = Effect.fnUntraced(function* (input: RecordAppendedChunksInput) {
  const { upload, existingChunks, written, lastWritten, markerKey, commitDigest } = input;
  const database = yield* Database;
  const now = yield* nowSeconds;
  const writtenKeys = written.map((item) => item.key);
  const nextSize = upload.byte_offset + written.reduce((total, item) => total + item.size, 0);
  const chunks = [...existingChunks, ...written];
  // The marker leaves the queue in the same batch, but only when the update
  // recorded this write: its keys are unique, so finding the last one in the
  // session's chunk list proves it. An error or interruption here is ambiguous
  // (D1 may have committed without replying), so nothing is deleted.
  const [result] = yield* database.d1('dockerUploads.appendChunk', (d1) =>
    d1.batch([
      d1
        .prepare(
          `
          UPDATE docker_uploads
          SET status = 'receiving', byte_offset = ?, r2_chunks_json = ?, updated_at = unixepoch(),
            expected_digest = ?, commit_final_size = ?
          WHERE id = ? AND status IN ('started', 'receiving') AND byte_offset = ? AND expected_digest IS NULL AND expires_at > ?
          RETURNING id
        `,
        )
        .bind(
          nextSize,
          JSON.stringify(chunks),
          commitDigest,
          commitDigest === null ? null : nextSize - upload.byte_offset,
          upload.id,
          upload.byte_offset,
          now,
        ),
      d1
        .prepare(
          `
          DELETE FROM docker_object_deletions
          WHERE object_key = ?
            AND EXISTS (SELECT 1 FROM docker_uploads WHERE id = ? AND instr(r2_chunks_json, ?) > 0)
        `,
        )
        .bind(markerKey, upload.id, JSON.stringify(lastWritten.key)),
    ]),
  );
  if (result?.results.length !== 1) {
    // Another request moved the offset, or the session was cancelled, committed
    // or expired while this one wrote: this request's objects are not recorded
    // anywhere, so removing them cannot affect the winner.
    yield* discardWrittenObjects(upload.id, writtenKeys);
    return yield* new UploadConflictError();
  }

  return nextSize;
});

/**
 * Creates the write marker of one request (nothing is queued yet).
 */
const writeMarker = Effect.fnUntraced(function* (upload: UploadRow, deadline: number) {
  const key = `${upload.r2_key}.writes/${yield* (yield* Ids).uuid}`;
  let queued = false;
  return {
    key,
    checkDeadline: Effect.gen(function* () {
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* new UploadWriterExpiredError();
      }

      return undefined;
    }),
    ensureQueued: Effect.gen(function* () {
      if (!queued) {
        yield* queueWriteMarker(upload.id, key);
        queued = true;
      }
    }),
  } satisfies WriteMarker;
});

/**
 * Records, before any R2 I/O, that this request may leave chunk objects under the session prefix,
 * so an interrupted writer cannot orphan an object: the scheduled cleanup never takes a marker
 * while its session is active, and once the session has ended and the writer deadline plus a margin
 * has passed it flags the session for one more prefix sweep. One statement per request, however
 * many pieces the body is split into.
 */
const queueWriteMarker = Effect.fnUntraced(function* (uploadId: string, key: string) {
  const database = yield* Database;
  yield* database.d1('dockerUploads.queueWriteMarker', (d1) =>
    d1
      .prepare('INSERT INTO docker_object_deletions (object_key, upload_id) VALUES (?, ?)')
      .bind(key, uploadId)
      .run(),
  );
});

/**
 * Builds the temporary R2 key for one upload chunk object. The write id makes the key unique to one
 * write, so two requests that race for the same offset never overwrite each other's object and a
 * failed request deletes only its own.
 */
function uploadChunkKey(upload: UploadRow, index: number, offset: number, writeId: string): string {
  return `${upload.r2_key}.chunks/${index + 1}-${offset}-${writeId}`;
}

/**
 * Writes a chunk whose byte length is known up front as one R2 object.
 */
const writeKnownLengthChunk = Effect.fnUntraced(function* (input: WriteKnownLengthInput) {
  const { upload, existingChunks, chunk, size, marker } = input;
  const storage = yield* ObjectStorage;
  const key = uploadChunkKey(
    upload,
    existingChunks.length,
    upload.byte_offset,
    yield* (yield* Ids).uuid,
  );
  // Checked before the object is written so a refused chunk leaves nothing behind.
  if (!chunkListHasRoom(existingChunks, key)) {
    return yield* new UploadTooManyChunksError();
  }

  yield* marker.ensureQueued;
  // onError (not tapError) so defects and interruption also remove the object.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const body = chunk instanceof Uint8Array ? chunk : yield* fixedLengthBody(chunk, size);
      yield* marker.checkDeadline;
      yield* storage.put(key, body);
    }),
  ).pipe(Effect.onError(() => discardWrittenObjects(upload.id, [key])));
  return { key, offset: upload.byte_offset, size } satisfies UploadChunk;
});

/**
 * Splits a body of unknown length into bounded R2 chunk objects.
 *
 * Only one piece is buffered at a time, and the configured maximum blob size is enforced while
 * reading so oversized bodies stop early. A piece is written once the buffer reaches
 * {@link STREAMED_PIECE_BYTES}, counted after a whole read chunk is added, so pieces may exceed
 * that size by up to one chunk. An upload started before a deploy still commits after it: the
 * commit reads the keys recorded in the session.
 *
 * With `declaredSize` (a length implied by `Content-Range`) the body must be exactly that long; a
 * longer or shorter body fails with {@link UploadBodyLengthError} and the pieces already written
 * are deleted.
 *
 * The body reader is cancelled when the stream ends, fails or the fiber is interrupted, and any
 * failure or interruption deletes the pieces already written.
 */
const writeStreamedChunks = Effect.fnUntraced(function* (input: WriteStreamedInput) {
  const { upload, existingChunks, stream, maxReceivedSize, declaredSize, marker } = input;
  const storage = yield* ObjectStorage;
  const ids = yield* Ids;
  const written: Array<UploadChunk> = [];
  const attemptedKeys: Array<string> = [];
  const buffer = createCoalescingBuffer();
  let offset = upload.byte_offset;

  const flush = Effect.fnUntraced(function* () {
    const buffered = buffer.size();
    if (buffered === 0) {
      return undefined;
    }

    const key = uploadChunkKey(
      upload,
      existingChunks.length + written.length,
      offset,
      yield* ids.uuid,
    );
    if (!chunkListHasRoom([...existingChunks, ...written], key)) {
      return yield* new UploadTooManyChunksError();
    }

    yield* marker.ensureQueued;
    yield* marker.checkDeadline;
    attemptedKeys.push(key);
    yield* storage.put(key, buffer.drain());
    written.push({ key, offset, size: buffered });
    offset += buffered;
    return undefined;
  });

  const receive = Effect.fnUntraced(function* (piece: Uint8Array) {
    if (piece.byteLength === 0) {
      return undefined;
    }

    const nextTotal = offset + buffer.size() + piece.byteLength;
    if (nextTotal > maxReceivedSize) {
      return yield* new UploadTooLargeError();
    }

    if (declaredSize !== null && nextTotal - upload.byte_offset > declaredSize) {
      return yield* new UploadBodyLengthError();
    }

    buffer.push(piece);
    if (buffer.size() >= STREAMED_PIECE_BYTES) {
      yield* flush();
    }

    return undefined;
  });
  yield* Stream.fromReadableStream({
    evaluate: () => stream,
    onError: (cause) =>
      new StorageError({ operation: 'readUploadBody', key: upload.r2_key, cause }),
  }).pipe(
    Stream.runForEach(receive),
    Effect.andThen(
      Effect.gen(function* () {
        if (declaredSize !== null && offset + buffer.size() - upload.byte_offset !== declaredSize) {
          return yield* new UploadBodyLengthError();
        }

        yield* flush();
        return undefined;
      }),
    ),
    // onError (not tapError) so defects and interruption also clean up the
    // chunks already written instead of orphaning them in R2.
    Effect.onError(() => discardWrittenObjects(upload.id, attemptedKeys)),
  );
  return written;
});

/**
 * Streams the upload's chunk objects in order as one Web stream, opening each object only once the
 * previous one has been read to the end.
 *
 * A missing chunk object fails the stream with a `StorageError`. Cancelling the stream interrupts
 * it and cancels the chunk currently being read.
 */
export const uploadBodyStream = Effect.fnUntraced(function* (upload: UploadRow) {
  const storage = yield* ObjectStorage;
  const chunks = parseUploadChunks(upload.r2_chunks_json);
  const body: Stream.Stream<Uint8Array, StorageError> = Stream.fromIterable(chunks).pipe(
    // Sequential by default: chunk N + 1 is not opened before chunk N is done.
    Stream.flatMap((chunk) => chunkObjectStream(storage, chunk)),
  );
  return yield* Stream.toReadableStreamEffect(body);
});

/**
 * Streams the bytes of one stored chunk object, failing with a `StorageError` when the object is
 * missing or cannot be read. The object body is cancelled when the stream ends early.
 */
function chunkObjectStream(
  storage: ObjectStorage['Service'],
  chunk: UploadChunk,
): Stream.Stream<Uint8Array, StorageError> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const object = yield* storage.get(chunk.key);
      if (object === null) {
        return yield* new StorageError({
          operation: 'getUploadChunk',
          key: chunk.key,
          cause: new Error('missing docker upload chunk'),
        });
      }

      return Stream.fromReadableStream<Uint8Array, StorageError>({
        evaluate: () => object.body,
        onError: (cause) =>
          new StorageError({ operation: 'readUploadChunk', key: chunk.key, cause }),
      });
    }),
  );
}
